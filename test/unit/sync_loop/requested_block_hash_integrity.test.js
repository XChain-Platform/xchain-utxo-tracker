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
const { fetchNextBlock } = require('../../../src/XChainUtxoTracker/sync_loop_block_fetch.js');

const HEADER = Buffer.alloc(80, 0x22).toString('hex');
const BLOCK = HEADER + '00'.repeat(16);

function headerHash(hex) {
    const first = crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest();
    return Buffer.from(crypto.createHash('sha256').update(first).digest()).reverse().toString('hex');
}

function syncWith(hash) {
    return {
        prefetchQueue: [{ height: 9, promise: Promise.resolve({ hash, hex: BLOCK }) }],
        auxPowParseFailureHeight: null,
        auxPowParseFailures: 0,
        blockFetchFailureHeight: null,
        blockFetchFailures: 0,
    };
}

function tracker() {
    return {
        shouldReassembleBlock: () => false,
        noteAuxPowParseFailure: (height, oldHeight, count) => ({ height, count }),
        noteBlockFetchFailure: (height, oldHeight, count) => ({ height, count: count + 1 }),
        sleep: async () => {},
    };
}

describe('sync loop requested block hash integrity', function () {
    it('routes a prefetched header mismatch through the fetch-failure path', async function () {
        const sync = syncWith('00'.repeat(32));
        expect(await fetchNextBlock.call(tracker(), sync, 9)).to.equal(null);
        expect(sync.blockFetchFailures).to.equal(1);
        expect(sync.auxPowParseFailures).to.equal(0);
    });

    it('returns a prefetched body whose header matches its requested hash', async function () {
        const hash = headerHash(HEADER);
        expect(await fetchNextBlock.call(tracker(), syncWith(hash), 9)).to.deep.equal({ hash, hex: BLOCK });
    });
});
