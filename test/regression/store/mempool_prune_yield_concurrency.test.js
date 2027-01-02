'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const XChainUtxoTracker = require('../../../src/XChainUtxoTracker');
const LevelUpStore = require('../../../src/store/level_up_db');
const { kTx } = require('../../../src/store/level_up_db/key_codec');
const { flushBatch, resyncMempoolAfterReorg } = require('../../../src/XChainUtxoTracker/sync_loop_block_apply');
const { revokeMempoolReadiness } = require('../../../src/XChainUtxoTracker/mempool_readiness');

const txid = n => BigInt(n).toString(16).padStart(64, '0');
const TIP_HASH = 'a'.repeat(64);

async function makeTracker(count = 4096, seedMempool = true) {
  const tracker = new XChainUtxoTracker(
    'bitcoin-regtest', '127.0.0.1', '18443', 'user', 'pass', 'test-db', false
  );
  const db = new LevelUpStore('yield-confirmed-' + Date.now(), true);
  const mempoolDb = new LevelUpStore('yield-mempool-' + Date.now(), true);
  await db.createDatabase();
  await mempoolDb.createDatabase();
  await db.setLastBlockHeight(10);
  await db.setLastBlockHash(TIP_HASH);
  await db.endTransaction(true);
  const txids = Array.from({ length: count }, (_, i) => txid(i));
  if (seedMempool) {
    await mempoolDb.db.batch(txids.map(id => ({
      type: 'put', key: kTx(id), value: Buffer.alloc(64)
    })));
  }
  let listings = 0;
  tracker.connector = {
    getRawMempool: async () => { listings++; return txids.slice().reverse(); },
    getRawTransactions: async chunk => chunk.map(() => null),
    getBlockchainInfo: async () => ({ blocks: 10, bestblockhash: TIP_HASH }),
  };
  Object.assign(tracker, { db, mempoolDb, blockchainInfoLastBlock: 10, synced: true });
  tracker.sleep = ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 2)));
  return { tracker, db, mempoolDb, txids, listings: () => listings };
}

function runAtYield(mempoolDb, action) {
  const original = mempoolDb.deleteAndCompareTxsNotInList.bind(mempoolDb);
  mempoolDb.deleteAndCompareTxsNotInList = async (...args) => {
    mempoolDb.deleteAndCompareTxsNotInList = original;
    const duringWalk = new Promise((resolve, reject) => setImmediate(() => {
      Promise.resolve(action()).then(resolve, reject);
    }));
    const result = await original(...args);
    await duringWalk;
    return result;
  };
}

async function replaceMempoolStore(fx, label, installNow = true) {
  const replacement = new LevelUpStore('yield-replacement-' + label + '-' + Date.now(), true);
  await replacement.createDatabase();
  await replacement.endTransaction();
  let touches = 0;
  for (const method of ['beginTransaction', 'deleteAndCompareTxsNotInList', 'endTransaction']) {
    const original = replacement[method].bind(replacement);
    replacement[method] = async (...args) => { touches++; return original(...args); };
  }
  const install = () => {
    fx.tracker.mempoolDb = replacement;
    revokeMempoolReadiness.call(fx.tracker);
  };
  if (installNow) install();
  return { replacement, touches: () => touches, install };
}

async function expectReplacementPassEnds(fx, replacementInfo) {
  const { replacement, touches } = replacementInfo;
  expect(fx.tracker.mempoolBusy).to.equal(false);
  expect(fx.tracker.mempoolReconverged).to.equal(false);
  expect(fx.mempoolDb.transactionArray).to.equal(null);
  expect(replacement.transactionArray).to.equal(null);
  expect(touches()).to.equal(0);
  expect((await replacement.db.iterator().all()).length).to.equal(0);

  await fx.tracker.updateMempool();
  expect(touches()).to.be.greaterThan(0);
  expect(fx.tracker.mempoolReconverged).to.equal(true);
  expect(replacement.transactionArray).to.equal(null);
}

async function closeFixture(fx) {
  if (fx.tracker.mempoolInterval) clearInterval(fx.tracker.mempoolInterval);
  try { await fx.db.close(); } catch (_) {}
  try { await fx.mempoolDb.close(); } catch (_) {}
}

async function waitUntil(condition, label) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

describe('mempool prune yield concurrency', function () {
  this.timeout(30000);

  it('keeps readiness false and lets address-side work run during the walk', async function () {
    const fx = await makeTracker();
    try {
      fx.tracker.mempoolReconverged = true;
      let ran = false;
      runAtYield(fx.mempoolDb, async () => {
        ran = true;
        expect(fx.tracker.mempoolBusy).to.equal(true);
        expect(fx.mempoolDb.transactionArray).to.be.instanceOf(Map);
        const freshness = XChainUtxoTracker.computeFreshness(10, 10, true,
          { mempoolReconverged: fx.tracker.mempoolReconverged });
        expect(freshness.mempool_ready).to.equal(false);
        expect(await fx.tracker.getTxBlockAt(txid(999999))).to.equal(null);
      });
      await fx.tracker.updateMempool();
      expect(ran).to.equal(true);
      expect(fx.tracker.mempoolReconverged).to.equal(true);
    } finally { await closeFixture(fx); }
  });

  it('makes a block flush wait until the open prune transaction commits', async function () {
    const fx = await makeTracker();
    let flushPromise;
    try {
      fx.tracker.cleanupAgedBlocks = async () => {};
      runAtYield(fx.mempoolDb, async () => {
        expect(fx.tracker.mempoolBusy).to.equal(true);
        expect(fx.mempoolDb.transactionArray).to.be.instanceOf(Map);
        await fx.db.beginTransaction();
        const sync = { _t: { commit: 0, cleanup: 0 },
          pendingMempoolTxCleanup: [fx.txids[0]], blocksCount: 1,
          transactionsCount: 1, inputsCount: 0, outputsCount: 0 };
        flushPromise = flushBatch.call(fx.tracker, sync,
          { reason: 'tip', heapMB: 0 }, 'b'.repeat(64), 11);
      });
      await fx.tracker.updateMempool();
      expect(flushPromise).to.be.instanceOf(Promise);
      await flushPromise;
      expect(await fx.mempoolDb.db.get(kTx(fx.txids[0]))).to.equal(undefined);
      expect(fx.mempoolDb.transactionArray).to.equal(null);
    } finally { await closeFixture(fx); }
  });
});

describe('mempool prune stop and reorg concurrency', function () {
  this.timeout(30000);

  it('finishes safely when shutdown is requested during the walk', async function () {
    const fx = await makeTracker();
    try {
      fx.tracker.mempoolReconverged = true;
      runAtYield(fx.mempoolDb, () => {
        expect(fx.mempoolDb.transactionArray).to.be.instanceOf(Map);
        fx.tracker.stop();
        fx.tracker.synced = false;
        revokeMempoolReadiness.call(fx.tracker);
      });
      await fx.tracker.updateMempool();
      expect(fx.tracker.drainRequested).to.equal(true);
      expect(fx.tracker.mempoolBusy).to.equal(false);
      expect(fx.tracker.mempoolReconverged).to.equal(false);
      expect(fx.mempoolDb.transactionArray).to.equal(null);
    } finally { await closeFixture(fx); }
  });

  it('keeps a reorg-stale pass unready and runs a fresh pass afterward', async function () {
    const fx = await makeTracker();
    try {
      fx.tracker.mempoolReconverged = true;
      fx.tracker.mempoolInterval = setInterval(() => {}, 1e9);
      runAtYield(fx.mempoolDb, () => {
        expect(fx.mempoolDb.transactionArray).to.be.instanceOf(Map);
        resyncMempoolAfterReorg.call(fx.tracker);
      });
      await fx.tracker.updateMempool();
      expect(fx.tracker.mempoolReconverged).to.equal(false);
      await waitUntil(() => fx.tracker.mempoolReconverged && !fx.tracker.mempoolBusy,
        'the post-reorg pass');
      expect(fx.listings()).to.equal(2);
    } finally { await closeFixture(fx); }
  });

  it('leaves no transaction or busy flag when getRawMempool fails', async function () {
    const fx = await makeTracker(0);
    try {
      fx.tracker.mempoolReconverged = true;
      const transactionBefore = fx.mempoolDb.transactionArray;
      fx.tracker.connector.getRawMempool = async () => { throw new Error('rpc unavailable'); };
      await fx.tracker.updateMempool();
      expect(fx.tracker.mempoolBusy).to.equal(false);
      expect(fx.tracker.mempoolReconverged).to.equal(false);
      expect(fx.mempoolDb.transactionArray).to.equal(transactionBefore);
    } finally { await closeFixture(fx); }
  });
});

describe('mempool store replacement concurrency', function () {
  this.timeout(30000);

  it('keeps one store when replacement happens during the prune walk', async function () {
    const fx = await makeTracker();
    let replacementInfo;
    try {
      runAtYield(fx.mempoolDb, async () => {
        replacementInfo = await replaceMempoolStore(fx, 'walk');
      });
      await fx.tracker.updateMempool();
      await expectReplacementPassEnds(fx, replacementInfo);
    } finally {
      if (replacementInfo) await replacementInfo.replacement.close();
      await closeFixture(fx);
    }
  });

  it('keeps one store when replacement happens during a batch fetch', async function () {
    const fx = await makeTracker(1, false);
    let replacementInfo;
    try {
      fx.tracker.connector.getRawTransactions = async chunk => {
        replacementInfo = await replaceMempoolStore(fx, 'fetch');
        return chunk.map(() => null);
      };
      await fx.tracker.updateMempool();
      fx.tracker.connector.getRawTransactions = async chunk => chunk.map(() => null);
      await expectReplacementPassEnds(fx, replacementInfo);
    } finally {
      if (replacementInfo) await replacementInfo.replacement.close();
      await closeFixture(fx);
    }
  });

  it('keeps one store when replacement happens during the yield between batches', async function () {
    const fx = await makeTracker(1001, false);
    let replacementInfo;
    try {
      replacementInfo = await replaceMempoolStore(fx, 'yield', false);
      let fetches = 0;
      fx.tracker.connector.getRawTransactions = async chunk => {
        if (++fetches === 1) setImmediate(replacementInfo.install);
        return chunk.map(() => null);
      };
      await fx.tracker.updateMempool();
      expect(fetches).to.equal(1);
      await expectReplacementPassEnds(fx, replacementInfo);
    } finally {
      if (replacementInfo) await replacementInfo.replacement.close();
      await closeFixture(fx);
    }
  });
});
