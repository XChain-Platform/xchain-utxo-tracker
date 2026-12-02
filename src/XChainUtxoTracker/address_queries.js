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

const { createHash } = require('crypto')
const util = require('../common/util')
const { satoshiToDecimalString } = require('./catch_up_helpers.js')
const { MAX_ADDRESS_OUTPUTS } = require('./constants.js')
const { withStoreRead } = require('./store_commit_lock.js')
const { addressToScript, canonicalP2shAddress } = require('./address_script.js')

module.exports = {
    canonicalP2shAddress,

    // Both store snapshots are taken under the store-commit lock (store_commit_lock.js).
    async getBalanceInfo(address){
        return withStoreRead(this, () => readBalanceInfo.call(this, address))
    },

    async getUtxosAddress(address, options){
        return withStoreRead(this, () => readUtxosAddress.call(this, address, options))
    },

    async getFirstSeen(address){
        const script = addressToScript(address, this.network)
        const scriptHash = createHash('sha256').update(script).digest('hex')

        const record = await this.db.getOutputScriptBlock(scriptHash)
        // An address this tracker has never seen has no first-seen height to report.
        if (!record) return null

        return { height: record.h }
    },

    // The tx's block row labelled with the committed tip, both read under the
    // store-commit lock so the label is the tip the row was read at.
    async getTxBlockAt(txid){
        return withStoreRead(this, () => this.db.getTxBlock(txid))
    },

    // getFirstSeen's answer with the snapshot it was read at, under the store-commit lock.
    async getFirstSeenAt(address){
        const script = addressToScript(address, this.network)
        const scriptHash = createHash('sha256').update(script).digest('hex')
        return withStoreRead(this, async () => {
            const snapshot = await readCommittedSnapshot.call(this)
            const record = await this.db.getOutputScriptBlock(scriptHash)
            snapshot.mempoolReconverged = this.mempoolReconverged === true
            return { firstSeen: record ? { height: record.h } : null, ...snapshot }
        })
    }
}

// The committed height, tip hash and reorg count, read under the lock with the rows they label.
async function readCommittedSnapshot(){
    // Read the committed height inside the read lock, so the reported height is the one these rows came from.
    const committedHeight = await this.db.getLastBlockHeight()
    // Read the tip hash with it: the same batch commits both, and a same-height reorg changes only the hash.
    const committedHash = await this.db.getLastBlockHash()
    // Read the reorg count here too: a same-height reorg moves it before the replacement block commits.
    const reorgCount = this.reorgCount
    return { committedHeight, committedHash, reorgCount, mempoolEpoch: this.mempoolEpoch }
}

// get_info's body: the confirmed snapshot, then the mempool snapshot.
async function readBalanceInfo(address){
    let script = addressToScript(address, this.network)
    let scriptHash = createHash('sha256').update(script).digest('hex')
    const snapshot = await readCommittedSnapshot.call(this)
    const { confirmedOutputs, mempoolOutputs } = await readBalanceOutputs.call(this, scriptHash)
    // Use the committed snapshot until the live node tip has completed its first read.
    const maturityTip = this.blockchainInfoLastBlock >= 0
        ? this.blockchainInfoLastBlock
        : snapshot.committedHeight
    const confirmed = await readConfirmedBalance.call(this, confirmedOutputs, maturityTip)
    let utxosPending = 0

    for (let nextOutput of mempoolOutputs) {
        // See the confirmed-output loop above: a txid that is not 64 chars is a
        // corrupt record and can never spend validly.
        let txid = requireFullTxid(nextOutput)

        // Skip an outpoint already counted from the confirmed store (just-mined
        // tx still present in both stores during the cleanup window).
        if (confirmed.confirmedKeys.has(txid + ':' + nextOutput.vout)) continue

        let mempoolInput = await this.mempoolDb.getInput(txid, nextOutput.vout)
        if (mempoolInput == null) {
            confirmed.pendingBalance += BigInt(nextOutput.value)
            utxosPending++
        }
    }

    snapshot.mempoolReconverged = this.mempoolReconverged === true
    return withReadSnapshot(balanceInfoResult.call(this, address, { ...confirmed, utxosPending }), snapshot)
}

// Collect confirmed balance fields and the outpoints the mempool scan must skip.
async function readConfirmedBalance(confirmedOutputs, maturityTip){
    const result = {
        confirmedBalance: 0n,
        pendingBalance: 0n,
        totalReceived: 0n,
        immatureBalance: 0n,
        utxosConfirmed: 0,
        confirmedKeys: new Set()
    }
    for (let nextOutput of confirmedOutputs) {
        // Match getUtxosAddress's fail-loud guard for corrupt txids.
        const txid = requireFullTxid(nextOutput)
        result.confirmedKeys.add(txid + ':' + nextOutput.vout)
        const amount = BigInt(nextOutput.value)
        const confirmations = outputConfirmations(nextOutput, maturityTip)
        if (confirmedOutputWithholding(nextOutput, confirmations, this.coinbaseMaturity) === 'immature'){
            result.immatureBalance += amount
        }
        // Note: with REMOVE_SPENT=true, totalReceived only reflects currently unspent confirmed outputs
        result.totalReceived += amount
        // Count a confirmed output spent in the mempool as confirmed but pending out.
        const mempoolInput = await this.mempoolDb.getInput(txid, nextOutput.vout)
        if (mempoolInput != null) result.pendingBalance -= amount
        result.confirmedBalance += amount
        result.utxosConfirmed++
    }
    return result
}

// Load both stores in the same confirmed-then-mempool order used by get_info.
async function readBalanceOutputs(scriptHash){
    const confirmedOutputs = await this.db.getOutputsScriptPubKey(scriptHash, { maxOutputs: MAX_ADDRESS_OUTPUTS })
    const mempoolOutputs = await this.mempoolDb.getOutputsScriptPubKey(scriptHash, { maxOutputs: MAX_ADDRESS_OUTPUTS })
    return { confirmedOutputs, mempoolOutputs }
}

// get_utxos's body: the confirmed snapshot, then the mempool snapshot.
async function readUtxosAddress(address, { limit = null, after = null } = {}){
    const { scriptHash, scriptPubKeyHex, paged, pageLimit } = utxoQueryPlan(address, this.network, limit)
    const snapshot = await readCommittedSnapshot.call(this)

    // Paged mode pulls one bounded page of confirmed outputs (resuming from
    // `after`); unbounded mode pulls everything but is capped by the
    // MAX_ADDRESS_OUTPUTS safety ceiling.
    let confirmedOutputs = await this.db.getOutputsScriptPubKey(scriptHash, paged
        ? { limit: pageLimit, after }
        : { maxOutputs: MAX_ADDRESS_OUTPUTS })
    const nextCursor = nextPageCursor(confirmedOutputs, paged, pageLimit)

    // Mempool outputs are unpaginated (the mempool set is small and bounded).
    // In paged mode include them only on the first page (after == null) so they
    // are not duplicated across pages read from one committed height.
    let mempoolOutputs = (!paged || after == null)
        ? await this.mempoolDb.getOutputsScriptPubKey(scriptHash, { maxOutputs: MAX_ADDRESS_OUTPUTS })
        : []

    let results = []
    // Outpoints emitted from the confirmed store, so the mempool loop can skip
    // a just-mined tx that still lives in both stores during the deferred
    // cleanup window (otherwise the same outpoint is returned twice, handing
    // the encoder a duplicate input).
    const confirmedKeys = new Set()

    for (let nextOutput of confirmedOutputs) {
        let txid = claimConfirmedOutpoint(confirmedKeys, nextOutput)

        // Skip confirmed outputs being spent in the mempool. getInput keys on
        // the full txid, matching insertInput.
        let mempoolInput = await this.mempoolDb.getInput(txid, nextOutput.vout)
        if (mempoolInput != null) continue

        addServableConfirmedUtxo.call(this, results, nextOutput, txid, scriptPubKeyHex)
    }

    for (let nextOutput of mempoolOutputs) {
        await addServableMempoolUtxo.call(this, results, nextOutput, { confirmedKeys, paged, scriptPubKeyHex })
    }

    snapshot.mempoolReconverged = this.mempoolReconverged === true
    return withNextCursor(results, paged, nextCursor, snapshot)
}

// Adds the response entry for one mempool output, unless the confirmed store
// already serves that outpoint or another mempool tx spends it.
async function addServableMempoolUtxo(results, nextOutput, { confirmedKeys, paged, scriptPubKeyHex }){
    // See the confirmed-output loop above: a txid that is not 64 chars is a
    // corrupt record and can never spend validly.
    let txid = requireFullTxid(nextOutput)
    // Skip an outpoint already emitted from the confirmed store (just-mined
    // tx still present in both stores during the cleanup window). confirmedKeys
    // is a fast path but only holds THIS page's confirmed rows: in paged mode
    // the confirmed twin of a both-stores outpoint can sit on a later page, so
    // the page-scoped set misses it and the same outpoint would be returned
    // twice across pages (handing the encoder a duplicate input). Fall back to
    // a point-probe of the confirmed store's live H record, which is page
    // independent, so the outpoint is emitted only from the confirmed store.
    if (confirmedKeys.has(txid + ':' + nextOutput.vout)) return
    // Across pages the page's own list cannot see an outpoint emitted on an
    // earlier page, so ask the confirmed store directly.
    if (paged && await this.db.hasOutputForTx(txid, nextOutput.vout)) return
    // Skip mempool outputs that are also spent by another mempool tx
    let mempoolInput = await this.mempoolDb.getInput(txid, nextOutput.vout)
    if (mempoolInput != null) return
    results.push(mempoolUtxo(nextOutput, txid, scriptPubKeyHex))
}

// The fail-loud txid guard: a served output must carry its full 64-char txid.
function requireFullTxid(nextOutput){
    let txid = nextOutput.fullTxid || nextOutput.txid

    // A valid txid is the full 32-byte hash (64 hex chars). The O value's
    // fullTxid comes first; a value without one falls back to the O key, which
    // in store layout 2 is the whole txid too. Anything shorter can never
    // produce a valid spend, so fail loudly here rather than letting a
    // truncated id silently corrupt a downstream PSBT. A layout 1 store, whose
    // keys held 16-char prefixes, is refused at boot (store_layout.js) before
    // any read reaches this guard.
    if (txid.length !== 64) {
        throw new Error(
            `UTXO record is missing a fullTxHash (got ${txid.length}-char key prefix instead of a 64-char txid).` +
            ` The O key must hold the whole 32-byte txid, so this record is corrupt; rebuild this LevelDB before use.` +
            ` UTXO key: ${nextOutput.txid}`
        )
    }
    return txid
}

// The fail-loud txid guard for one confirmed output, then its outpoint recorded
// so the mempool loop can skip the same coin.
function claimConfirmedOutpoint(confirmedKeys, nextOutput){
    let txid = requireFullTxid(nextOutput)
    confirmedKeys.add(txid + ':' + nextOutput.vout)
    return txid
}

// The address's script keys and the paging plan of one get_utxos call.
function utxoQueryPlan(address, network, limit){
    let script = addressToScript(address, network)
    let scriptHash = createHash('sha256').update(script).digest('hex')
    let scriptPubKeyHex = util.uint8ArrayToHex(script)

    const paged = Number.isFinite(limit) && limit > 0
    const pageLimit = paged ? Math.floor(limit) : null
    return { scriptHash, scriptPubKeyHex, paged, pageLimit }
}

// Continuation cursor for the next page, captured BEFORE the loop below
// rewrites each output's `txid` to the full hash. The cursor is the last
// *scanned* confirmed DB key (txid:vout), independent of mempool-spend
// filtering. Only set when a full page was read (more rows may remain). Pages
// are gap- and repeat-free only at one committed height: a block committed between
// pages can re-serve page 1's mempool output as confirmed, so a pager restarts when sync.tracker_height
// or sync.committed_hash moves (a same-height reorg keeps the height and changes the hash); REST carries
// them as X-Tracker-Height and X-Tracker-Tip-Hash, beside X-Reorg-Count. A pager
// also restarts when mempool_epoch moves because later pages filter against it.
function nextPageCursor(confirmedOutputs, paged, pageLimit){
    return (paged && confirmedOutputs.length === pageLimit)
        ? confirmedOutputs[confirmedOutputs.length - 1].txid + ':' + confirmedOutputs[confirmedOutputs.length - 1].vout
        : null
}

// Adds the response entry for one confirmed output the mempool is not
// spending, unless the output is withheld.
function outputConfirmations(nextOutput, tipHeight){
    return tipHeight - nextOutput.height + 1
}

function confirmedOutputWithholding(nextOutput, confirmations, coinbaseMaturity){
    if (confirmations < 0) return 'negative'
    if (nextOutput.coinbase && coinbaseMaturity > 0 && confirmations < coinbaseMaturity) return 'immature'
    return null
}

function addServableConfirmedUtxo(results, nextOutput, txid, scriptPubKeyHex){
    const confirmations = outputConfirmations(nextOutput, this.blockchainInfoLastBlock)
    const withholding = confirmedOutputWithholding(nextOutput, confirmations, this.coinbaseMaturity)

    // Withhold an output whose count came out NEGATIVE. blockchainInfoLastBlock
    // is -1 both in the constructor and again at the top of every startTracking
    // run, so until the first getblockchaininfo lands this subtraction is
    // negative for every stored output. The consumer contract is non-negative:
    // xchain-encoder validator.js validateUtxoEntry and UtxoTracker.js both
    // throw `confirmations must be a non-negative integer`, and that throw
    // aborts the WHOLE address fetch, not just the one entry. Zero is
    // deliberately still served: it is the encoder's unconfirmed marker
    // (`confirmations == 0`) and the pinned stale-tip behaviour in
    // test/boundary/confirmations.test.js, so only the value that would throw
    // is dropped.
    if (withholding === 'negative') return

    // Withhold immature coinbase outputs: every node rejects a spend
    // of a coinbase output below coinbaseMaturity confirmations, so serving
    // it as spendable would hand a caller an input that can never confirm.
    // The depth is per coin/network, not a universal 100 (src/chain/coinbase_maturity.js).
    // Legacy O-records carry coinbase=false and are unaffected. Coinbase
    // outputs only exist in the confirmed store, so no equivalent filter is
    // needed on the mempool loop below.
    if (withholding === 'immature') return

    nextOutput.txid = txid
    nextOutput.confirmations = confirmations
    // Two money fields, units differing by 10^8, and both are served.
    // `value` is SATOSHIS as an exact decimal string (it can exceed
    // 2^53-1 on DOGE, so parse it as a BigInt): it is the field to spend
    // and to sum, and the only one the encoder validates. `amount` is
    // COIN-denominated, derived from `value` for display, and must never
    // be spent or summed as satoshis. Confusing the two cost xchain-hub a
    // live incident (satoshis summed into a whole-coin floor left the
    // guard inert); its xchain-hub/src/lib/utxo_balance.js helper exists
    // because of it.
    nextOutput.amount = satoshiToDecimalString(nextOutput.value)
    nextOutput.scriptPubKey = scriptPubKeyHex
    results.push(nextOutput)
}

// The response entry for one mempool output nothing else spends.
function mempoolUtxo(nextOutput, txid, scriptPubKeyHex){
    nextOutput.txid = txid
    nextOutput.height = null
    nextOutput.confirmations = 0
    // Same dual-unit contract as the confirmed loop above: `value` is
    // satoshis and is what gets spent, `amount` is the derived
    // coin-denominated display string.
    nextOutput.amount = satoshiToDecimalString(nextOutput.value)
    nextOutput.scriptPubKey = scriptPubKeyHex
    return nextOutput
}

// Expose the continuation cursor as a non-enumerable property so the array
// still serializes as a bare UTXO list (preserving the existing API/JSON-RPC
// contract) while the REST layer can read it for the X-Next-Cursor header.
function withNextCursor(results, paged, nextCursor, snapshot){
    if (paged) Object.defineProperty(results, 'nextCursor', { value: nextCursor, enumerable: false })
    return withReadSnapshot(results, snapshot)
}

// Carry the height, tip hash and reorg count read under the lock, for the response's freshness fields.
// Non-enumerable, so the serialized body keeps its shape.
function withReadSnapshot(target, { committedHeight, committedHash, reorgCount, mempoolEpoch, mempoolReconverged }){
    Object.defineProperty(target, 'committedHeight', { value: committedHeight, enumerable: false })
    if (typeof committedHash === 'string') Object.defineProperty(target, 'committedHash', { value: committedHash, enumerable: false })
    if (typeof reorgCount === 'number') Object.defineProperty(target, 'reorgCount', { value: reorgCount, enumerable: false })
    if (typeof mempoolEpoch === 'number') Object.defineProperty(target, 'mempoolEpoch', { value: mempoolEpoch, enumerable: false })
    if (typeof mempoolReconverged === 'boolean') Object.defineProperty(target, 'mempoolReconverged', { value: mempoolReconverged, enumerable: false })
    return target
}

// The get_info response body, balances as coin-denominated decimal strings.
function balanceInfoResult(address, {
    confirmedBalance, pendingBalance, totalReceived, immatureBalance, utxosConfirmed, utxosPending
}){
    return {
        "address": address,
        "type": this.getAddressType(address, this.network),
        "balances": {
            "confirmed": satoshiToDecimalString(confirmedBalance),
            "pending": satoshiToDecimalString(pendingBalance),
            "received": satoshiToDecimalString(totalReceived),
            "immature": satoshiToDecimalString(immatureBalance)
        },
        "utxos": {
            "confirmed": utxosConfirmed,
            "pending": utxosPending
        }
    }
}
