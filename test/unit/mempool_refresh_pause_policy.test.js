'use strict';

// Copyright © 2025–2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const sinon = require('sinon');
const XChainUtxoTracker = require('../../src/XChainUtxoTracker');

const BATCH_SIZE = 1000;
const TIP_HASH = 'a'.repeat(64);
const txid = n => BigInt(n).toString(16).padStart(64, '0');

function fakeStore() {
  return {
    begins: 0,
    commits: 0,
    async beginTransaction() { this.begins++; },
    async endTransaction(commit = true) { if (commit !== false) this.commits++; },
    async deleteAndCompareTxsNotInList() {
      return { transactionsDeleted: 0, inputsDeleted: 0, outputsDeleted: 0 };
    }
  };
}

function makeTracker(batchCount) {
  const tracker = new XChainUtxoTracker(
    'bitcoin-regtest', '127.0.0.1', '18443', 'user', 'pass', 'test-db', false
  );
  const listed = Array.from({ length: batchCount * BATCH_SIZE }, (_, i) => txid(i));
  tracker.db = {
    getLastBlockHeight: async () => 10,
    getLastBlockHash: async () => TIP_HASH
  };
  tracker.mempoolDb = fakeStore();
  tracker.connector = {
    getRawMempool: async () => listed.slice(),
    getBlockchainInfo: async () => ({ blocks: 10, bestblockhash: TIP_HASH }),
    getRawTransactions: async chunk => chunk.map(() => null)
  };
  return tracker;
}

async function runWithFakeClock(clock, batchCount) {
  const tracker = makeTracker(batchCount);
  const sleep = sinon.spy(tracker, 'sleep');
  const started = Date.now();
  const update = tracker.updateMempool();
  await clock.runAllAsync();
  await update;
  return { sleeps: sleep.withArgs(1500).callCount, elapsed: Date.now() - started };
}

describe('mempool refresh pause policy', function () {
  let clock;

  beforeEach(function () { clock = sinon.useFakeTimers(); });
  afterEach(function () { sinon.restore(); });

  it('sleeps only when a pass exceeds ten batches', async function () {
    const cases = [
      { batches: 1, sleeps: 0, elapsed: 0 },
      { batches: 3, sleeps: 0, elapsed: 0 },
      { batches: 10, sleeps: 0, elapsed: 0 },
      { batches: 11, sleeps: 10, elapsed: 15000 },
      { batches: 160, sleeps: 159, elapsed: 238500 }
    ];
    for (const expected of cases) {
      const actual = await runWithFakeClock(clock, expected.batches);
      expect(actual, expected.batches + ' batches').to.deep.equal({
        sleeps: expected.sleeps, elapsed: expected.elapsed
      });
    }
  });
});

describe('mempool refresh event-loop yields', function () {
  afterEach(function () { sinon.restore(); });

  it('observes a stop requested between unthrottled batches', async function () {
    const tracker = makeTracker(3);
    let fetches = 0;
    tracker.connector.getRawTransactions = async chunk => {
      fetches++;
      if (fetches === 1) setImmediate(() => tracker.stop());
      if (fetches === 2) expect(tracker.drainRequested).to.equal(true);
      return chunk.map(() => null);
    };
    const sleep = sinon.spy(tracker, 'sleep');

    await tracker.updateMempool();

    expect(fetches).to.equal(3);
    expect(sleep.called).to.equal(false);
    expect(tracker.drainRequested).to.equal(true);
  });

  it('cancels against the captured store when it is replaced at a yield', async function () {
    const tracker = makeTracker(3);
    const original = tracker.mempoolDb;
    const replacement = fakeStore();
    let fetches = 0;
    tracker.connector.getRawTransactions = async chunk => {
      fetches++;
      if (fetches === 1) setImmediate(() => { tracker.mempoolDb = replacement; });
      return chunk.map(() => null);
    };

    await tracker.updateMempool();

    expect(fetches).to.equal(1);
    expect(original.commits).to.equal(2);
    expect(replacement.begins).to.equal(0);
    expect(tracker.mempoolReconverged).to.equal(false);
    expect(tracker.mempoolBusy).to.equal(false);
  });
});
