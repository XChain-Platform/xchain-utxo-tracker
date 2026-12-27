'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const { expect } = require('chai');
const { performance } = require('node:perf_hooks');
const methods = require('../../../src/store/level_up_db/blocks_and_transactions');
const { kTx } = require('../../../src/store/level_up_db/key_codec');

const txid = n => BigInt(n).toString(16).padStart(64, '0');

function referenceDiff(stored, listed, keepOnly) {
  const remaining = listed.slice();
  const deleted = [];
  for (const id of stored) {
    const index = remaining.indexOf(id);
    if (index >= 0) remaining.splice(index, 1);
    else if (!keepOnly) deleted.push(id);
  }
  return { remaining, deleted };
}

async function runDiff(stored, listed, keepOnly) {
  const deleted = [];
  const subject = {
    db: { async * iterator() { for (const id of stored) yield [kTx(id)]; } },
    deleteTransaction: async id => { deleted.push(id); },
    deleteInputsByHints: async ids => ids.length * 2,
    deleteOutputsByHints: async ids => ids.length * 3,
  };
  const remaining = listed.slice();
  const result = await methods.deleteAndCompareTxsNotInList.call(
    subject, remaining, { keepOnly }
  );
  return { remaining, deleted, result };
}

function deterministicCases() {
  const a = txid(1), b = txid(2), c = txid(3), d = txid(4);
  return [
    { stored: [], listed: [], name: 'empty' },
    { stored: [a, b], listed: [], name: 'all gone' },
    { stored: [], listed: [c, d], name: 'all new' },
    { stored: [a, b], listed: [a, a, b, c], name: 'duplicates' },
  ];
}

function randomCases() {
  let state = 0x12345678;
  const next = max => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state % max;
  };
  const cases = [];
  for (let pass = 0; pass < 100; pass++) {
    const stored = [...new Set(Array.from({ length: next(35) }, () => txid(next(50))))].sort();
    const listed = Array.from({ length: next(45) }, () => txid(next(60))).sort();
    cases.push({ stored, listed, name: 'random ' + pass });
  }
  return cases;
}

async function assertEquivalent(testCase, keepOnly) {
  const expected = referenceDiff(testCase.stored, testCase.listed, keepOnly);
  const actual = await runDiff(testCase.stored, testCase.listed, keepOnly);
  expect(actual.remaining, testCase.name).to.deep.equal(expected.remaining);
  expect(actual.deleted, testCase.name).to.deep.equal(expected.deleted);
  expect(actual.result, testCase.name).to.deep.equal({
    transactionsDeleted: expected.deleted.length,
    inputsDeleted: expected.deleted.length * 2,
    outputsDeleted: expected.deleted.length * 3,
  });
}

describe('mempool transaction diff scaling', function () {
  this.timeout(30000);

  it('matches the previous result for edge cases and random duplicate lists', async function () {
    for (const testCase of deterministicCases().concat(randomCases())) {
      await assertEquivalent(testCase, false);
      await assertEquivalent(testCase, true);
    }
  });

  it('yields often enough at mainnet scale to keep timer delay below 200 ms', async function () {
    const count = 161600;
    const stored = Array.from({ length: count }, (_, i) => txid(i * 2));
    const listed = stored.slice(100).concat(
      Array.from({ length: 300 }, (_, i) => txid(count * 2 + i * 2 + 1))
    ).sort();
    let previous = performance.now(), maxDelay = 0, ticks = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      maxDelay = Math.max(maxDelay, now - previous);
      previous = now;
      ticks++;
    }, 10);
    await new Promise(resolve => setImmediate(resolve));
    const actual = await runDiff(stored, listed, false);
    await new Promise(resolve => setImmediate(resolve));
    clearInterval(timer);

    expect(actual.remaining).to.have.length(300);
    expect(actual.result.transactionsDeleted).to.equal(100);
    expect(ticks, 'the walk never yielded to a timer').to.be.greaterThan(2);
    expect(maxDelay, 'event-loop delay in milliseconds').to.be.lessThan(200);
  });
});
