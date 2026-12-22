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

// Regression: a DOGE block whose AuxPoW section skipAuxPow cannot traverse
// used to fail the strip path until the streak was misdiagnosed as a
// pruned-node desync and halted the tracker. After AUXPOW_REASSEMBLE_AFTER
// consecutive failures at one height the loop now rebuilds the pure block
// from getblockheader + verbose getblock + per-txid getrawtransaction,
// never reading the AuxPoW bytes.

const { expect } = require('chai');
const crypto = require('crypto');
const BlockchainConnector = require('../../src/chain/blockchain_connector');
const { encodeVarintHex } = require('../../src/chain/blockchain_connector');
const XChainUtxoTracker = require('../../src/XChainUtxoTracker');
const { AUXPOW_REASSEMBLE_AFTER, MAX_BLOCK_FETCH_RETRIES } = require('../../src/XChainUtxoTracker');
const XChainBlockDecoder = require('../../src/chain/XChainBlockDecoder');

// Minimal legacy tx (1 coinbase-style input, 1 empty-script output).
const TX_HEX =
    '01000000' +
    '01' +
    '0000000000000000000000000000000000000000000000000000000000000000' +
    'ffffffff' + '00' + 'ffffffff' +
    '01' + '0100000000000000' + '00' +
    '00000000';
const TXID = 'a'.repeat(64);
// A second transaction, apart from TX_HEX by its lock time: no block may repeat one.
const TX2_HEX = TX_HEX.slice(0, -8) + '01000000';
const TXID2 = 'b'.repeat(64);
// 80-byte header (160 hex chars). Reassembly copies it as is; its merkle root is
// that of a block holding TX_HEX then TX2_HEX, so the two-tx reassembled block decodes
// (the block decoder refuses a root that does not match the transactions).
const sha256d = (bytes) => crypto.createHash('sha256').update(crypto.createHash('sha256')
    .update(bytes).digest()).digest();
const TWO_TX_ROOT = sha256d(Buffer.concat([TX_HEX, TX2_HEX].map(hex => sha256d(Buffer.from(hex, 'hex'))))).toString('hex');
const HEADER_HEX = '04016200' + '11'.repeat(32) + TWO_TX_ROOT + '11'.repeat(12);

function makeConnector(overrides) {
    const connector = new BlockchainConnector('127.0.0.1', 0, 'user', 'pass');
    return Object.assign(connector, overrides);
}

async function caught(task) {
    try {
        await task();
        return null;
    } catch (err) {
        return err;
    }
}

function expectMalformedReply(err, method) {
    expect(err).to.be.an('error');
    expect(err.message).to.match(new RegExp(method + ' returned malformed block hex'));
    expect(err.auxPowParseFailure).to.equal(undefined);
}

function malformedBatchReply(method, value) {
    return async (payload) => ({
        data: payload.map((request, id) => ({
            id,
            result: request.method === 'getblockhash'
                ? 'ab'.repeat(32)
                : (request.method === method ? value : HEADER_HEX),
        })),
    });
}

describe('malformed-AuxPoW block reassembly fallback', function () {

    it('encodeVarintHex encodes each varint width and refuses >2^32-1', function () {
        expect(encodeVarintHex(0)).to.equal('00');
        expect(encodeVarintHex(0xFC)).to.equal('fc');
        expect(encodeVarintHex(0xFD)).to.equal('fdfd00');
        expect(encodeVarintHex(0xFFFF)).to.equal('fdffff');
        expect(encodeVarintHex(0x10000)).to.equal('fe00000100');
        expect(encodeVarintHex(0xFFFFFFFF)).to.equal('feffffffff');
        expect(() => encodeVarintHex(0x100000000)).to.throw(/out of supported range/);
    });
});

describe('malformed-AuxPoW block reassembly fallback', function () {

    describe('BlockchainConnector.getBlockReassembled', function () {
        it('rebuilds header + tx-count varint + raw txs, parseable as a block', async function () {
            const connector = makeConnector({
                getBlockHeader: async () => HEADER_HEX,
                getBlockVerbose: async () => ({ tx: [TXID, TXID2] }),
                getRawTransaction: async (txid) => (txid === TXID ? TX_HEX : TX2_HEX),
            });
            const hex = await connector.getBlockReassembled('hash');
            expect(hex).to.equal(HEADER_HEX + '02' + TX_HEX + TX2_HEX);
            const block = new XChainBlockDecoder('dogecoin-mainnet').blockFromHex(hex);
            expect(block.transactions.length).to.equal(2);
        });

        it('uses only the first 80 header bytes when getblockheader appends AuxPoW bytes', async function () {
            const connector = makeConnector({
                getBlockHeader: async () => HEADER_HEX + 'ab'.repeat(40),
                getBlockVerbose: async () => ({ tx: [TXID] }),
                getRawTransaction: async () => TX_HEX,
            });
            expect(await connector.getBlockReassembled('hash')).to.equal(HEADER_HEX + '01' + TX_HEX);
        });

        it('rejects a malformed getblockheader reply before any per-tx fetch', async function () {
            const badHeaders = [{}, 123, 'abc', HEADER_HEX.slice(0, -2), HEADER_HEX.slice(0, -1) + 'z'];
            for (const bad of badHeaders) {
                let verboseCalls = 0;
                let rawCalls = 0;
                const connector = makeConnector({
                    getBlockHeader: async () => bad,
                    getBlockVerbose: async () => { verboseCalls++; return { tx: [TXID] }; },
                    getRawTransaction: async () => { rawCalls++; return TX_HEX; },
                });
                const err = await caught(() => connector.getBlockReassembled('hash'));
                expectMalformedReply(err, 'getblockheader');
                expect(verboseCalls).to.equal(0);
                expect(rawCalls).to.equal(0);
            }
        });

        it('fails loudly when an in-block tx cannot be fetched', async function () {
            const connector = makeConnector({
                getBlockHeader: async () => HEADER_HEX,
                getBlockVerbose: async () => ({ tx: [TXID] }),
                getRawTransaction: async () => null,
            });
            let err = null;
            try { await connector.getBlockReassembled('hash'); } catch (e) { err = e; }
            expect(err).to.be.an('error');
            expect(err.message).to.match(/no raw tx for in-block txid/);
        });
    });
});

describe('malformed-AuxPoW block reassembly fallback', function () {

    describe('BlockchainConnector.getBlockReassembled batching', function () {
        const saved = process.env.UTXO_TRACKER_RPC_CONCURRENCY;
        beforeEach(function () { process.env.UTXO_TRACKER_RPC_CONCURRENCY = '3'; });
        afterEach(function () {
            if (saved === undefined) delete process.env.UTXO_TRACKER_RPC_CONCURRENCY;
            else process.env.UTXO_TRACKER_RPC_CONCURRENCY = saved;
        });

        it('fetches in parallel waves no wider than the bound, keeping block order', async function () {
            const txids = Array.from({ length: 10 }, (_, i) => String(i).repeat(64).slice(0, 64));
            let inFlight = 0;
            let peak = 0;
            const connector = makeConnector({
                getBlockHeader: async () => HEADER_HEX,
                getBlockVerbose: async () => ({ tx: txids }),
                getRawTransaction: async (txid) => {
                    peak = Math.max(peak, ++inFlight);
                    // Stagger by event-loop turns so later txids complete first without wall-clock timing.
                    for (let turns = 10 - Number(txid[0]); turns > 0; turns--) {
                        await new Promise((r) => setImmediate(r));
                    }
                    inFlight--;
                    return 'aa' + txid.slice(0, 2);
                },
            });
            const hex = await connector.getBlockReassembled('hash');
            expect(peak).to.equal(3);
            expect(hex).to.equal(HEADER_HEX + '0a' + txids.map((t) => 'aa' + t.slice(0, 2)).join(''));
        });

        it('keeps the underlying fault as cause and code on the rethrow', async function () {
            const fault = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
            const connector = makeConnector({
                getBlockHeader: async () => HEADER_HEX,
                getBlockVerbose: async () => ({ tx: [TXID] }),
                getRawTransaction: async () => { throw fault; },
            });
            let err = null;
            try { await connector.getBlockReassembled('hash'); } catch (e) { err = e; }
            expect(err.message).to.match(/reassembling a block without auxpow\. socket hang up/);
            expect(err.code).to.equal('ECONNRESET');
            expect(err.cause).to.equal(fault);
        });
    });
});

describe('malformed-AuxPoW block reassembly fallback', function () {

    describe('XChainUtxoTracker.shouldReassembleBlock', function () {
        const call = (ctx, ...args) => XChainUtxoTracker.prototype.shouldReassembleBlock.call(ctx, ...args);

        it('fires only at the threshold, at the same height, on an AuxPoW chain', function () {
            expect(call({ auxPow: true }, 100, 100, AUXPOW_REASSEMBLE_AFTER)).to.equal(true);
            expect(call({ auxPow: true }, 100, 100, AUXPOW_REASSEMBLE_AFTER - 1)).to.equal(false);
            expect(call({ auxPow: true }, 100, 99, AUXPOW_REASSEMBLE_AFTER)).to.equal(false);
            expect(call({ auxPow: false }, 100, 100, AUXPOW_REASSEMBLE_AFTER)).to.equal(false);
        });

        it('threshold sits well below the desync halt bound so the fallback gets attempts in', function () {
            expect(AUXPOW_REASSEMBLE_AFTER).to.be.below(MAX_BLOCK_FETCH_RETRIES);
        });
    });
});

describe('malformed-AuxPoW block reassembly fallback', function () {

    // Reassembly issues one getrawtransaction per transaction in the block. Aiming
    // that fan-out at a node that is merely unreachable makes an outage worse, so
    // only a tagged AuxPoW-strip fault may feed the streak that triggers it. The
    // decoder twin has counted the two separately since its own escalation misfired
    // on ~15s of node unavailability; the tracker counted every failure alike.
    describe('XChainUtxoTracker.noteAuxPowParseFailure (transport vs content)', function () {
        const note   = (...args) => XChainUtxoTracker.prototype.noteAuxPowParseFailure.call({}, ...args);
        const should = (streak) => XChainUtxoTracker.prototype.shouldReassembleBlock.call(
            { auxPow: true }, 100, streak.height, streak.count);

        function run(height, errors) {
            let streak = { height: null, count: 0 };
            for (const e of errors) streak = note(height, streak.height, streak.count, e);
            return streak;
        }
        const transport = () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        const bare      = () => new Error('There were problems getting a block hex. ');
        const content   = () => Object.assign(new Error('cannot traverse auxpow'), { auxPowParseFailure: true });
        const times     = (n, f) => Array.from({ length: n }, f);

        it('does not escalate on transport faults, however long the streak', function () {
            const n = AUXPOW_REASSEMBLE_AFTER + 3;
            expect(run(100, times(n, transport)).count).to.equal(0);
            expect(should(run(100, times(n, transport)))).to.equal(false);
            expect(should(run(100, times(n, bare)))).to.equal(false);
        });

        it('escalates once the strip itself has failed at the threshold', function () {
            const streak = run(100, times(AUXPOW_REASSEMBLE_AFTER, content));
            expect(streak.count).to.equal(AUXPOW_REASSEMBLE_AFTER);
            expect(should(streak)).to.equal(true);
            expect(should(run(100, times(AUXPOW_REASSEMBLE_AFTER - 1, content)))).to.equal(false);
        });

        it('a transport blip mid-recovery holds the parse streak rather than rewinding it', function () {
            const errors = times(AUXPOW_REASSEMBLE_AFTER - 1, content).concat([transport(), content()]);
            expect(should(run(100, errors))).to.equal(true);
        });

        it('a height change restarts the parse streak', function () {
            let streak = run(100, times(AUXPOW_REASSEMBLE_AFTER, content));
            streak = note(101, streak.height, streak.count, content());
            expect(streak).to.deep.equal({ height: 101, count: 1 });
            streak = note(102, streak.height, streak.count, transport());
            expect(streak).to.deep.equal({ height: 102, count: 0 });
        });
    });
});

describe('malformed-AuxPoW block reassembly fallback', function () {

    describe('BlockchainConnector AuxPoW fault tagging', function () {
        // AuxPoW version bit set, 160-char header, and a block body skipAuxPow cannot
        // traverse: the throw comes from the bytes, which is the content fault.
        const UNSTRIPPABLE_BLOCK = HEADER_HEX + 'ff';
        const transport = () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });

        it('getBlockWithoutAuxPow rethrows a transport fault untagged, code intact', async function () {
            for (const overrides of [
                { getBlockHeader: async () => { throw transport(); }, getBlock: async () => 'ignored' },
                { getBlockHeader: async () => HEADER_HEX, getBlock: async () => { throw transport(); } },
            ]) {
                let err = null;
                try { await makeConnector(overrides).getBlockWithoutAuxPow('hash'); } catch (e) { err = e; }
                expect(err).to.be.an('error');
                expect(err.code).to.equal('ECONNRESET');
                expect(err.auxPowParseFailure).to.equal(undefined);
            }
        });

        it('getBlockWithoutAuxPow tags a strip fault and keeps the cause', async function () {
            const connector = makeConnector({
                getBlockHeader: async () => HEADER_HEX,
                getBlock: async () => UNSTRIPPABLE_BLOCK,
            });
            let err = null;
            try { await connector.getBlockWithoutAuxPow('hash'); } catch (e) { err = e; }
            expect(err).to.be.an('error');
            expect(err.auxPowParseFailure).to.equal(true);
            expect(err.cause).to.be.an('error');
        });

        it('getBlockWithoutAuxPow leaves malformed RPC replies untagged', async function () {
            for (const bad of [{}, 123, 'abc', HEADER_HEX.slice(0, -1) + 'z']) {
                const badHeader = makeConnector({
                    getBlockHeader: async () => bad,
                    getBlock: async () => HEADER_HEX,
                });
                expectMalformedReply(await caught(() => badHeader.getBlockWithoutAuxPow('hash')), 'getblockheader');

                const badBlock = makeConnector({
                    getBlockHeader: async () => HEADER_HEX,
                    getBlock: async () => bad,
                });
                expectMalformedReply(await caught(() => badBlock.getBlockWithoutAuxPow('hash')), 'getblock');
            }
        });
    });
});

describe('malformed-AuxPoW block reassembly fallback', function () {

    describe('BlockchainConnector AuxPoW fault tagging', function () {
        const UNSTRIPPABLE_BLOCK = HEADER_HEX + 'ff';
        const transport = () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });

        it('getBlocksBatchWithoutAuxPow tags a strip fault but not a batch RPC fault', async function () {
            // The prefetch queue is the tracker's normal block source on an AuxPoW
            // chain, so this is where a genuinely malformed block actually fails.
            const batchOk = async (payload) => ({
                data: payload.map((p, i) => ({
                    id: i,
                    result: p.method === 'getblockhash' ? 'ab'.repeat(32)
                        : (p.method === 'getblockheader' ? HEADER_HEX : UNSTRIPPABLE_BLOCK)
                }))
            });
            let err = null;
            try {
                await makeConnector({ postWithRetry: batchOk }).getBlocksBatchWithoutAuxPow([100]);
            } catch (e) { err = e; }
            expect(err).to.be.an('error');
            expect(err.auxPowParseFailure).to.equal(true);
            expect(err.message).to.match(/block 100/);

            err = null;
            try {
                await makeConnector({ postWithRetry: async () => { throw transport(); } })
                    .getBlocksBatchWithoutAuxPow([100]);
            } catch (e) { err = e; }
            expect(err).to.be.an('error');
            expect(err.code).to.equal('ECONNRESET');
            expect(err.auxPowParseFailure).to.equal(undefined);
        });

        it('getBlocksBatchWithoutAuxPow leaves malformed RPC replies untagged', async function () {
            for (const bad of [{}, 123, 'abc', HEADER_HEX.slice(0, -1) + 'z']) {
                const badHeader = makeConnector({ postWithRetry: malformedBatchReply('getblockheader', bad) });
                const headerErr = await caught(() => badHeader.getBlocksBatchWithoutAuxPow([100]));
                expectMalformedReply(headerErr, 'getblockheader');
                expect(headerErr.message).to.match(/block 100/);

                const badBlock = makeConnector({ postWithRetry: malformedBatchReply('getblock', bad) });
                const blockErr = await caught(() => badBlock.getBlocksBatchWithoutAuxPow([100]));
                expectMalformedReply(blockErr, 'getblock');
                expect(blockErr.message).to.match(/block 100/);
            }
        });
    });
});
