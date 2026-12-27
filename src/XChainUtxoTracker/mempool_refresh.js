/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************
 *
 * XChain UTXO Tracker - UTXO Tracker Class
 *
 ********************************************************************/

const nodeUtil = require('node:util')
const XChainBlockDecoder = require('../chain/XChainBlockDecoder')
const { MEMPOOL_BATCH_SIZE, MEMPOOL_FAST_BATCH_LIMIT, MEMPOOL_INTER_BATCH_SLEEP,
    MEMPOOL_MAX_TX_FETCH_RETRIES, logger } = require('./constants.js')
const { withStoreCommit } = require('./store_commit_lock.js')
const { readinessGeneration, revokeMempoolReadiness } = require('./mempool_readiness.js')

module.exports = {
    async updateMempool(){
        if (!this.mempoolBusy){
            let mempoolStartTime = Date.now()
            this.mempoolBusy = true
            const mempoolStore = this.mempoolDb
            // Recorded before the listing: readiness withdrawn after this point
            // outdates what the pass lists, so the pass must not assert it.
            const generation = readinessGeneration.call(this)
            let rawMempool = []
            try {
                let rawMempoolUnordered = await this.connector.getRawMempool()
                // From this point the node's listing may name transactions the
                // store lacks. Keep readiness down until every new row commits.
                this.mempoolReconverged = false
                insertSortedTxids(rawMempool, rawMempoolUnordered)
            } catch (error){
                logger.error(nodeUtil.format('Error updating mempool: ' + error.message, error))
                // No replacement listing was committed, so readiness from an
                // earlier pass no longer describes the node's mempool.
                revokeMempoolReadiness.call(this)
                // Reset the busy flag: without this, a single transient
                // getRawMempool failure permanently locks out further mempool
                // updates for the lifetime of the process (next setInterval
                // tick sees mempoolBusy=true and bails).
                this.mempoolBusy = false
                return
            }

            // Read the tips after the listing, so a block mined since it shows as a mismatch.
            const mayDelete = await committedTipIsNodeTip.call(this)
            await reconvergeMempool.call(this, rawMempool, mempoolStartTime, mayDelete, generation, mempoolStore)
        } else {
            logger.info("Mempool is still busy")
        }
    }
}

// Sorts the node's listing once and copies its unique txids into rawMempool.
function insertSortedTxids(rawMempool, rawMempoolUnordered){
    rawMempoolUnordered.sort()
    let previous = null
    for (const txid of rawMempoolUnordered){
        if (txid === previous) continue
        rawMempool.push(txid)
        previous = txid
    }
}

// Allow the prune to delete only when the node's tip is the block this tracker
// committed: a tx missing from the listing may sit in a block not yet committed
// here, and deleting it early serves its spent outpoint as unspent. A failed read keeps every tx.
async function committedTipIsNodeTip(){
    try {
        const info = await this.connector.getBlockchainInfo()
        const height = await this.db.getLastBlockHeight()
        const hash = await this.db.getLastBlockHash()
        return Boolean(info) && Number(info.blocks) === height
            && typeof hash === 'string' && info.bestblockhash === hash
    } catch (err){
        logger.warn(nodeUtil.format('Mempool prune keeps every tx this pass: tip read failed: ' + (err && err.message)))
        return false
    }
}

// Phase 1 prunes the store to the node mempool, then phase 2 fetches and
// stages what is new one committed batch at a time. Readiness is asserted
// once every batch has landed and withdrawn on any fault; the pass always
// releases the busy flag.
async function reconvergeMempool(rawMempool, mempoolStartTime, mayDelete, generation, mempoolStore){
    const counts = { transactionsCount: 0, inputsCount: 0, outputsCount: 0,
        deletedTransactionsCount: 0, deletedInputsCount: 0, deletedOutputsCount: 0 }

    try {
        if (mempoolStoreWasReplaced.call(this, mempoolStore)) return
        await pruneMempoolStore.call(this, rawMempool, counts, mayDelete, mempoolStore)
        if (mempoolStoreWasReplaced.call(this, mempoolStore)) return
        logBatchEstimate(rawMempool)
        await fetchMempoolBatches.call(this, rawMempool, counts, mempoolStore)
        if (mempoolStoreWasReplaced.call(this, mempoolStore)) return
        markMempoolReconverged.call(this, counts, mempoolStartTime, generation, mempoolStore)
    } catch (error){
        withdrawMempoolReadiness.call(this, error)
    } finally {
        this.mempoolBusy = false
    }
}

// Fetch and throttle outside write transactions. Each fetched batch is staged
// and committed to the store captured when the pass started.
async function fetchMempoolBatches(rawMempool, counts, mempoolStore){
    let i = 0
    let consecutiveTxFetchFailures = 0
    const throttle = rawMempool.length > MEMPOOL_BATCH_SIZE * MEMPOOL_FAST_BATCH_LIMIT
    while(i<rawMempool.length){
        if (mempoolStoreWasReplaced.call(this, mempoolStore)) return
        let nextRawMempoolChunk = rawMempool.slice(i, i+MEMPOOL_BATCH_SIZE)
        let nextTxsHex = []
        try {
            nextTxsHex = await this.connector.getRawTransactions(nextRawMempoolChunk)
            if (mempoolStoreWasReplaced.call(this, mempoolStore)) return
            consecutiveTxFetchFailures = 0
        } catch (err){
            if (mempoolStoreWasReplaced.call(this, mempoolStore)) return
            consecutiveTxFetchFailures = consecutiveTxFetchFailures + 1
            noteTxFetchFailure.call(this, err, consecutiveTxFetchFailures)
            await this.sleep(1000)
            continue
        }

        await stageMempoolBatch.call(this, nextTxsHex, nextRawMempoolChunk,
            rawMempool, counts, mempoolStore)
        if (mempoolStoreWasReplaced.call(this, mempoolStore)) return

        i = i + MEMPOOL_BATCH_SIZE
        if (i < rawMempool.length) {
            if (throttle) await this.sleep(MEMPOOL_INTER_BATCH_SLEEP)
            else await new Promise(resolve => setImmediate(resolve))
        }
    }
}

async function pruneMempoolStore(rawMempool, counts, mayDelete, mempoolStore){
    // Phase 1: prune txs no longer in the node mempool and dedup
    // rawMempool down to only-new txids. This is a DB-only step
    // (no RPC or throttle sleep), so its write transaction covers only
    // the yielding walk and its commit. The old single begin/endTransaction
    // spanned the ENTIRE multi-batch fetch/sleep loop below, so on a
    // large mempool (50k txs -> tens of batches, ~1.5s sleep each)
    // the mempool write path stayed uncommitted for >75s. Pending
    // balances read from disk saw the previous pass's stale snapshot
    // for that whole window, and the batch commit landed all-or-
    // nothing at the very end. Scoping the transaction per-batch lets
    // each committed batch become queryable as soon as it lands.
    await mempoolStore.beginTransaction()
    try {
        //This deletes the txs that are in the database but not longer in the mempool. Also, it removes
        //the transactions that already exist in the database, leaving rawMempool only with the new transactions from the mempool
        // Off tip, dedup only: the block flush's cleanup removes mined txs, the next pass at tip evicted ones.
        let deletedInfo = await mempoolStore.deleteAndCompareTxsNotInList(rawMempool, { keepOnly: mayDelete !== true })
        // Commit as the store-commit lock's writer so no address read sees half of it.
        await withStoreCommit(this, async () => {
            await mempoolStore.endTransaction()
            // The epoch is a freshness token pagers compare between pages, so it moves
            // only when the prune removed rows. An idle 60 s pass deletes nothing; bumping
            // here made every long paged walk restart although nothing it reads changed.
            // New txs bump it when their batch commits.
            if (deletedInfo.transactionsDeleted || deletedInfo.inputsDeleted || deletedInfo.outputsDeleted) this.mempoolEpoch++
        })
        // rawMempool now holds only the txs the store still lacks, so the
        // store is a partial snapshot until the last batch lands. Readiness
        // was withdrawn immediately after the listing;
        // markMempoolReconverged re-asserts it after the final batch.
        counts.deletedTransactionsCount = deletedInfo.transactionsDeleted
        counts.deletedInputsCount = deletedInfo.inputsDeleted
        counts.deletedOutputsCount = deletedInfo.outputsDeleted
    } catch (err){
        // Close the prune transaction before rethrowing so the batch
        // loop below never starts on top of a half-open transaction.
        try { await mempoolStore.endTransaction(false) } catch (_) {}
        throw err
    }
}

function logBatchEstimate(rawMempool){
    // Large passes are throttled by an inter-batch sleep. Surface the deliberate
    // delay up front so operators can correlate reconvergence time with depth.
    if (rawMempool.length > MEMPOOL_BATCH_SIZE){
        const batchCount = Math.ceil(rawMempool.length / MEMPOOL_BATCH_SIZE)
        const pauseMs = batchCount > MEMPOOL_FAST_BATCH_LIMIT ? MEMPOOL_INTER_BATCH_SLEEP : 0
        const estimatedSeconds = ((batchCount - 1) * pauseMs) / 1000
        logger.info("Mempool update: "+batchCount+" batches required, estimated minimum reconvergence "+estimatedSeconds+"s")
    }
}

// A failed batch fetch, counted for get_sync_status and logged. The last
// failure allowed in a row throws instead, which ends the pass.
function noteTxFetchFailure(err, consecutiveTxFetchFailures){
    logger.info(err)
    // Increment the lifetime counter so get_sync_status can surface
    // that this node is degraded on mempool fetches.
    this.mempoolRpcFailures++
    this.lastMempoolErrorAt = Date.now()
    // If the node stays down, retrying forever here would keep
    // execution inside the outer try and never reach the finally
    // that resets mempoolBusy, locking out all future mempool
    // updates and block sync until a process restart. Bail out
    // after a bounded number of consecutive failures so the
    // finally fires and the next interval tick can recover.
    // The fetch runs before beginTransaction, so bailing here
    // never strands an open transaction.
    // Throw rather than break: Phase 1's prune already COMMITTED, so
    // abandoning the fetch here leaves a snapshot that is missing the
    // new mempool spends, and a plain break fell through to the
    // unconditional readiness assignment below and published it as
    // reconverged. getUtxosAddress then served the confirmed inputs of
    // spends it could not see. The outer catch de-asserts
    // readiness for this and every other mid-pass fault, and finally
    // still clears mempoolBusy so the next tick recovers.
    if (consecutiveTxFetchFailures >= MEMPOOL_MAX_TX_FETCH_RETRIES){
        logger.warn(nodeUtil.format("Giving up on this mempool pass after "+consecutiveTxFetchFailures+" consecutive getRawTransactions failures; will retry on the next interval.", err))
        throw new Error("mempool fetch incomplete after "+consecutiveTxFetchFailures+" consecutive getRawTransactions failures")
    }
    logger.info(nodeUtil.format("There was an error trying to get raw transactions from the mempool. Trying again...", err))
}

// Pending outputs are keyed on the txid the node listed, so the parse must hash to
// it. An MWEB-only tx (no transparent inputs or outputs) has no txid this parse can
// compute and nothing to stage, so it is skipped. Any other mismatch means the parse
// read different bytes than the node's, so it throws: the pass fails and readiness
// is withdrawn, as for a tx that does not parse at all.
function isStageableMempoolTx(tx, nodeTxid){
    if (tx.ins.length === 0 && tx.outs.length === 0) return false
    const computedTxid = tx.getId()
    if (computedTxid !== nodeTxid) {
        throw new Error('mempool tx ' + nodeTxid + ' parses to txid ' + computedTxid)
    }
    return true
}

// Parses and stages one fetched batch inside its own transaction, committed
// before the caller's inter-batch sleep so readers see it. nodeTxids is the
// batch's txid list; getRawTransactions answers in that order.
async function stageMempoolBatch(nextTxsHex, nodeTxids, rawMempool, counts, mempoolStore){
    await mempoolStore.beginTransaction()
    try {
        for (let nextTxHexIndex in nextTxsHex){
            let nextTxHex = nextTxsHex[nextTxHexIndex]

            if (nextTxHex != null){
                let nextTx = this.xchainBlockDecoder.txFromHex(nextTxHex)
                if (!isStageableMempoolTx(nextTx, nodeTxids[nextTxHexIndex])) continue

                let countInfo = await this.parseTransaction(mempoolStore, nextTx, null, -1, true)

                if (counts.transactionsCount % MEMPOOL_BATCH_SIZE == 0){
                    logger.info(""+counts.transactionsCount+" parsed txs of "+rawMempool.length)
                }

                counts.transactionsCount = counts.transactionsCount + 1
                counts.inputsCount = counts.inputsCount + countInfo["inputsCount"]
                counts.outputsCount = counts.outputsCount + countInfo["outputsCount"]
            }
        }
        // Commit as the store-commit lock's writer so no address read sees half of it.
        await withStoreCommit(this, async () => {
            await mempoolStore.endTransaction()
            this.mempoolEpoch++
        })
    } catch (err){
        // Discard this batch's staged writes and rethrow to the
        // outer handler; mempoolBusy is cleared in finally.
        try { await mempoolStore.endTransaction(false) } catch (_) {}
        throw err
    }
}

function mempoolStoreWasReplaced(mempoolStore){
    const replaced = this.mempoolDb !== mempoolStore
    if (replaced) logger.info("The mempool store was replaced during this pass; a fresh pass must assert readiness")
    return replaced
}

function markMempoolReconverged(counts, mempoolStartTime, generation, mempoolStore){
    // Every batch that was fetched has been committed, so the in-memory
    // mempool DB now reflects the listing this pass took: readiness can be
    // asserted unless it was withdrawn since the pass began, in which case
    // the listing predates that event and the next pass asserts it. Reset to
    // false on any synced=false transition and on mempool errors, which take
    // the catch path below.
    const outdated = mempoolStoreWasReplaced.call(this, mempoolStore)
        || readinessGeneration.call(this) !== generation
    if (outdated) logger.info("Mempool readiness was withdrawn during this pass, so it stays withdrawn until a later pass ends")
    else this.mempoolReconverged = true
    let mempoolEndTime = Date.now()
    let timeString = this.millisecondsToTimeString(mempoolEndTime-mempoolStartTime)

    logger.info("Mempool updated!"
        +" Transactions ("+counts.transactionsCount+" more, "+counts.deletedTransactionsCount+" less)"
        +" Inputs ("+counts.inputsCount+" more, "+counts.deletedInputsCount+" less) "
        +" Outputs("+counts.outputsCount+" more, "+counts.deletedOutputsCount+" less) ["+timeString+"]")
}

function withdrawMempoolReadiness(error){
    // Any failure in the prune/parse/commit path (txFromHex on
    // malformed hex, a parseTransaction error, or a DB I/O fault) must
    // not leave mempoolBusy stuck true; otherwise every subsequent
    // setInterval tick bails with "Mempool is still busy" and the
    // mempool silently stagnates for the lifetime of the process. Each
    // phase above already closes its own transaction on error, so there
    // is nothing left open to roll back here.
    logger.error(nodeUtil.format('Error during mempool update: ' + error.message, error))
    // Every route into this catch leaves a post-prune snapshot that is
    // missing some advertised mempool txs, so readiness must be withdrawn
    // rather than left asserted from an earlier good pass. The
    // next successful pass re-asserts it at the end of the try block.
    revokeMempoolReadiness.call(this)
}
