'use strict';

// Copyright © 2025–2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const http = require('node:http');
const { performance } = require('node:perf_hooks');
const bitcoin = require('bitcoinjs-lib');
const XChainUtxoTracker = require('../../../src/XChainUtxoTracker');
const LevelUpStore = require('../../../src/store/level_up_db');
const { kTx } = require('../../../src/store/level_up_db/key_codec');
const { createTestApp } = require('../../unit/api.test/support/test_app');

const STORED_COUNT = 160000;
const NEW_COUNT = 10000;
const TIP_HASH = 'b'.repeat(64);
const txid = n => BigInt(n).toString(16).padStart(64, '0');

async function seedTransactions(store, count) {
  const chunkSize = 10000;
  for (let start = 0; start < count; start += chunkSize) {
    const end = Math.min(start + chunkSize, count);
    const ops = Array.from({ length: end - start }, (_, offset) => ({
      type: 'put', key: kTx(txid(start + offset)), value: Buffer.alloc(64)
    }));
    await store.db.batch(ops);
  }
}

function newTransactions(count) {
  const raw = new Map();
  for (let i = 0; i < count; i++) {
    const tx = new bitcoin.Transaction();
    tx.version = 2;
    tx.locktime = i;
    tx.addInput(Buffer.alloc(32), 0xffffffff);
    tx.addOutput(Buffer.from([0x51]), 1n);
    raw.set(tx.getId(), tx.toHex());
  }
  return raw;
}

async function makeFixture() {
  const tracker = new XChainUtxoTracker(
    'bitcoin-regtest', '127.0.0.1', '18443', 'user', 'pass', 'test-db', false
  );
  const stamp = Date.now();
  const db = new LevelUpStore('silence-confirmed-' + stamp, true);
  const mempoolDb = new LevelUpStore('silence-mempool-' + stamp, true);
  await db.createDatabase();
  await mempoolDb.createDatabase();
  await db.setLastBlockHeight(10);
  await db.setLastBlockHash(TIP_HASH);
  await seedTransactions(mempoolDb, STORED_COUNT);
  const raw = newTransactions(NEW_COUNT);
  const listing = Array.from({ length: STORED_COUNT }, (_, i) => txid(i));
  listing.push(...raw.keys());
  let fetches = 0;
  tracker.connector = {
    getRawMempool: async () => listing.slice().reverse(),
    getRawTransactions: async chunk => { fetches++; return chunk.map(id => raw.get(id)); },
    getBlockchainInfo: async () => ({ blocks: 10, bestblockhash: TIP_HASH }),
    nodeReachability: () => ({ node_last_ok_at: Date.now(), node_unreachable: null })
  };
  Object.assign(tracker, { db, mempoolDb, synced: true, latestKnownChainTip: 10,
    blockchainInfoLastBlock: 10, lastNodeRpcOkAt: Date.now() });
  return { tracker, db, mempoolDb, fetches: () => fetches };
}

function requestStatus(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/status' }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
  });
}

async function monitorApi(port, state, completions) {
  while (state.running) {
    expect(await requestStatus(port)).to.equal(200);
    completions.push(performance.now());
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function closeFixture(fx, server) {
  if (server) await new Promise(resolve => server.close(resolve));
  try { await fx.db.close(); } catch (_) {}
  try { await fx.mempoolDb.close(); } catch (_) {}
}

describe('mempool refresh API event-loop budget', function () {
  this.timeout(30000);

  it('keeps API response silence below 200ms during ten new batches', async function () {
    const fx = await makeFixture();
    let server;
    try {
      const app = createTestApp(fx.tracker, '', { UTXO_TRACKER_RATE_LIMIT_RPM: 1000000 });
      server = await new Promise(resolve => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
      });
      const port = server.address().port;
      const completions = [performance.now()];
      const state = { running: true };
      const monitoring = monitorApi(port, state, completions);
      await new Promise(resolve => setImmediate(resolve));
      await fx.tracker.updateMempool();
      state.running = false;
      await monitoring;
      const gaps = completions.slice(1).map((time, i) => time - completions[i]);
      expect(gaps.length).to.be.greaterThan(0);
      expect(Math.max(...gaps)).to.be.lessThan(200);
      expect(fx.fetches()).to.equal(10);
    } finally {
      await closeFixture(fx, server);
    }
  });
});
