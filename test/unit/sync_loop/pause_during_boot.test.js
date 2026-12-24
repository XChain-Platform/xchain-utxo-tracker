'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const XChainUtxoTracker = require('../../../src/XChainUtxoTracker');
const { useSyncLoopHarness } = require('./support/harness');

function newTracker(label) {
    const tracker = new XChainUtxoTracker(
        'bitcoin-regtest', '127.0.0.1', 18443, 'user', 'pass',
        label + '-' + Math.random(), false
    );
    tracker.connector = {};
    tracker.updateMempool = async function () {};
    return tracker;
}

function oneTurn() {
    return new Promise(resolve => setImmediate(resolve));
}

describe('sync-loop administrative pause during boot', function () {
    const h = useSyncLoopHarness();

    for (const stale of ['parsingStopped', 'parsingAborted']) {
        it('does not accept stale ' + stale + ' while a relaunched store is booting', async function () {
            const tracker = newTracker('pause-boot-' + stale);
            h.tracker = tracker;
            tracker[stale] = true;
            tracker.sleep = oneTurn;
            let stopPromise;
            let stopSettled = false;

            tracker.initNativeHistory = async function () {
                expect(tracker.parsingStopped).to.equal(false);
                expect(tracker.parsingAborted).to.equal(false);
                stopPromise = tracker.stopParsing().then(() => { stopSettled = true; });
                await oneTurn();
                expect(stopSettled).to.equal(false);
            };

            await tracker.start();
            await stopPromise;
            expect(tracker.parsingStopped).to.equal(true);
            expect(tracker.db.db.status).to.equal('closed');
        });
    }

    it('closes a store when boot resumes directly into the halted state', async function () {
        const tracker = newTracker('pause-boot-halted');
        h.tracker = tracker;
        tracker.sleep = oneTurn;
        let stopPromise;

        tracker.resumeHaltFromMarker = async function () {
            stopPromise = tracker.stopParsing();
            tracker.enterHaltedState({ reason: 'persisted halt', at: 'now', height: 10 });
            return true;
        };

        await tracker.start();
        await stopPromise;
        expect(tracker.parsingAborted).to.equal(true);
        expect(tracker.parsingStopped).to.equal(true);
        expect(tracker.db.db.status).to.equal('closed');
    });
});
