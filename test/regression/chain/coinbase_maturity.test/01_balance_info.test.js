'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const { expect } = require('chai');
const crypto = require('crypto');
const bitcoin = require('bitcoinjs-lib');
const LevelUpStore = require('../../../../src/store/level_up_db');
const XChainUtxoTracker = require('../../../../src/XChainUtxoTracker');

async function createContext() {
  const tracker = new XChainUtxoTracker('bitcoin-regtest', '127.0.0.1', '18443', 'u', 'p', 'cb-info-db', false);
  const db = new LevelUpStore('cb-info-' + Date.now() + '-' + Math.random(), true);
  const mempoolDb = new LevelUpStore('cb-info-mp-' + Date.now() + '-' + Math.random(), true);
  await db.createDatabase();
  await mempoolDb.createDatabase();
  tracker.db = db;
  tracker.mempoolDb = mempoolDb;
  const hash = crypto.createHash('sha256').update(Buffer.from('coinbase-balance-fixture')).digest().subarray(0, 20);
  const address = bitcoin.payments.p2wpkh({ hash, network: tracker.network }).address;
  const script = bitcoin.address.toOutputScript(address, tracker.network);
  const scriptHash = crypto.createHash('sha256').update(script).digest('hex');
  return { tracker, db, mempoolDb, address, scriptHash };
}

async function closeContext({ db, mempoolDb }) {
  try { await db.close(); } catch (e) {}
  try { await mempoolDb.close(); } catch (e) {}
}

async function insertOutput(context, txid, height, coinbase) {
  const { db, scriptHash } = context;
  await db.insertOutput({ scriptPubKey: scriptHash, txHash: txid, outputIndex: 0,
    value: BigInt(5000000000), height, fullTxHash: txid, coinbase });
  await db.endTransaction(true);
  await db.beginTransaction();
}

describe('coinbase maturity balance info', function () {
  let context;
  beforeEach(async function () { context = await createContext(); });
  afterEach(async function () { await closeContext(context); });

  it('reports the immature part of confirmed with the same maturity boundary', async function () {
    const { tracker, db, address } = context;
    tracker.coinbaseMaturity = 100;
    tracker.blockchainInfoLastBlock = 150;
    await insertOutput(context, 'a'.repeat(64), 60, true);
    await insertOutput(context, 'b'.repeat(64), 40, true);
    await insertOutput(context, 'c'.repeat(64), 60, false);
    let info = await tracker.getBalanceInfo(address);
    const utxos = await tracker.getUtxosAddress(address);
    expect(info.balances.confirmed).to.equal('150.00000000');
    expect(info.balances.immature).to.equal('50.00000000');
    expect(utxos.reduce((sum, row) => sum + BigInt(row.value), 0n)).to.equal(10000000000n);
    tracker.blockchainInfoLastBlock = 159;
    info = await tracker.getBalanceInfo(address);
    expect(info.balances.immature).to.equal('0.00000000');
    tracker.blockchainInfoLastBlock = -1;
    db.getLastBlockHeight = async () => 150;
    info = await tracker.getBalanceInfo(address);
    expect(info.balances.immature).to.equal('50.00000000');
  });
});
