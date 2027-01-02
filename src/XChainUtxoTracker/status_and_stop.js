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

const bitcoin = require('bitcoinjs-lib')
const { MEMPOOL_INTERVAL } = require('./constants.js')

async function closeAbortedStore(tracker){
    if (tracker.parsingStopped) return
    await tracker.stopNativeHistory()
    await tracker.db.close()
    tracker.parsingStopped = true
}

function stopMempoolPolling(tracker){
    if (!tracker.mempoolInterval) return
    clearInterval(tracker.mempoolInterval)
    tracker.mempoolInterval = null
}

async function waitForParsingStop(tracker){
    let triesCount = 10
    while (!tracker.parsingStopped && !tracker.parsingAborted && triesCount > 0) {
        await tracker.sleep(1000)
        triesCount--
    }
    return triesCount
}

function restoreAfterStopTimeout(tracker){
    // A timed-out administrative pause must leave the loop running unless a
    // shutdown drain is latched, or it will later close the store without a relaunch.
    if (!tracker.drainRequested) {
        tracker.keepParsing = true
        if (tracker.mempoolInterval == null)
            tracker.mempoolInterval = setInterval(tracker.updateMempool.bind(tracker), MEMPOOL_INTERVAL)
    }
    throw new Error("There was an error trying to stop the parsing")
}

module.exports = {
    async sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    },

    millisecondsToTimeString(ms){
        var milliseconds = Math.floor((ms % 1000) / 100),
        seconds = Math.floor((ms / 1000) % 60),
        minutes = Math.floor((ms / (1000 * 60)) % 60),
        hours = Math.floor((ms / (1000 * 60 * 60)) % 24),
        days = Math.floor(ms / (1000 * 60 * 60 * 24));

        hours = (hours < 10) ? "0" + hours : hours;
        minutes = (minutes < 10) ? "0" + minutes : minutes;
        seconds = (seconds < 10) ? "0" + seconds : seconds;

        let result = hours + "h" + minutes + "m" + seconds + "." + milliseconds+"s";
        if (days > 0) result = days + "d " + result;
        return result;
    },

    isSynced(){
        return this.synced
    },

    // True once the mempool has reconverged at least once since the last
    // synced=true transition. Pairs with isSynced() to form the readiness signal:
    // synced alone can be true while the mempool DB is still empty/repopulating.
    isMempoolReconverged(){
        return this.mempoolReconverged
    },


    // Drain entry for SIGTERM (src/server/shutdown.js). Unlike stopParsing(), which is
    // the RPC-facing pause and RESTORES the loop when it cannot stop within ten
    // seconds, this latches the request: boot and a concurrent admin pause cannot
    // restore the loop. The caller bounds the wait with its hard-exit timer.
    stop(){
        this.drainRequested = true
        this.keepParsing = false
        if (this.mempoolInterval) {
            clearInterval(this.mempoolInterval)
            this.mempoolInterval = null
        }
    },

    async stopParsing(){
        this.keepParsing = false
        stopMempoolPolling(this)

        // An aborted loop cannot reach its normal close branch. Close it here,
        // including when the abort arrives while this call is waiting on boot.
        if (this.parsingAborted && !this.parsingStopped)
            await closeAbortedStore(this)
        if (this.parsingStopped) return true

        const triesCount = await waitForParsingStop(this)
        if (this.parsingAborted && !this.parsingStopped)
            await closeAbortedStore(this)
        if (triesCount === 0 && !this.parsingStopped)
            restoreAfterStopTimeout(this)
        return true
    },

    getAddressType(address, network) {
        address = this.canonicalP2shAddress(address, network)
        try {
            bitcoin.payments.p2pkh({ address, network })
            return 'p2pkh'
        } catch (e) {}

        try {
            bitcoin.payments.p2sh({ address, network });
            return 'p2sh'
        } catch (e) {}

        try {
            bitcoin.payments.p2wpkh({ address, network });
            return 'p2wpkh'
        } catch (e) {}

        try {
            bitcoin.payments.p2tr({ address, network });
            return 'p2tr';
        } catch (e) {}

        return "unknown"
    }
}
