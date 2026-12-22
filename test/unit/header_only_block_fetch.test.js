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
const { indexNextBlock } = require('../../src/XChainUtxoTracker/sync_loop_block_apply.js');
const failurePolicy = require('../../src/XChainUtxoTracker/fetch_failures_and_halt.js');

const HEADER_HEX = '00'.repeat(80);
const HEADER_HASH = crypto.createHash('sha256').update(crypto.createHash('sha256')
    .update(Buffer.from(HEADER_HEX, 'hex')).digest()).digest().reverse().toString('hex');

function makeSync(headerHex) {
    return {
        lastProcessedBlockIndex: 0,
        lastProcessedBlockHash: '0'.repeat(64),
        blocksQuantity: 0,
        pendingMempoolTxCleanup: [],
        blockTimestamps: [],
        blocksCount: 0,
        transactionsCount: 0,
        inputsCount: 0,
        outputsCount: 0,
        prefetchQueue: [{
            height: 1,
            promise: Promise.resolve({ hash: HEADER_HASH, hex: headerHex }),
        }],
        blockFetchFailures: 0,
        blockFetchFailureHeight: null,
        auxPowParseFailures: 0,
        auxPowParseFailureHeight: null,
        _t: { decode: 0 },
    };
}

describe('header-only block fetch', function () {
    it('counts a fetch failure without decoding or opening a store transaction', async function () {
        const calls = { decode: 0, begin: 0, sleep: 0 };
        const tracker = {
            auxPow: false,
            blockchainInfoLastBlock: 1,
            synced: true,
            mempoolInterval: null,
            shouldReassembleBlock: failurePolicy.shouldReassembleBlock,
            noteAuxPowParseFailure: failurePolicy.noteAuxPowParseFailure,
            noteBlockFetchFailure: failurePolicy.noteBlockFetchFailure,
            sleep: async () => { calls.sleep++; },
            xchainBlockDecoder: {
                blockFromHex: () => {
                    calls.decode++;
                    return { prevHash: Buffer.alloc(32), timestamp: 1 };
                },
            },
            db: { beginTransaction: async () => { calls.begin++; } },
        };
        const sync = makeSync(HEADER_HEX);

        await indexNextBlock.call(tracker, sync);

        expect(calls).to.deep.equal({ decode: 0, begin: 0, sleep: 1 });
        expect(sync.blockFetchFailures).to.equal(1);
        expect(sync.blockFetchFailureHeight).to.equal(1);
        expect(sync.auxPowParseFailures).to.equal(0);
        expect(sync.prefetchQueue).to.deep.equal([]);
    });
});
