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

// Regression: a bulk-sync rerun reuses intact concat artifacts.
//
// all-meta.dat holds variable-length block records, so its header carries
// record_size 0. Applying the fixed-record size rule to it refused every meta
// artifact and repeated the concat on every rerun. Reuse is limited to
// artifacts built from the current parse output: a parse run in the same work
// dir leaves intact files behind that describe the previous output.

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { expect } = require('chai');

const { OutputsWriter, SpendsWriter, MetaWriter } = require('../../../src/bulk_sync/writers.js');
const { phaseParse, concatOrReuse } = require('../../../src/bulk_sync/orchestrator/phases.js');

const ARGS = { network: 'bitcoin-regtest', from: 100, to: 103 };
// Two parse workers, two blocks each; block h carries h - 99 txids.
const RANGES = [[100, 101], [102, 103]];
const LAST_RECORD_BYTES = 76 + 32 * 4;

function writeWorker(parsedDir, [from, to], amount = 5000000000n) {
    const id = ['bitcoin', 'regtest', from, to];
    const file = (name) => path.join(parsedDir, `${name}-h${from}-h${to}.dat`);
    const outputs = new OutputsWriter(file('outputs'), ...id);
    const spends  = new SpendsWriter(file('spends'), ...id);
    const meta    = new MetaWriter(file('meta'), ...id);
    for (let h = from; h <= to; h++) {
        const hash = Buffer.alloc(32, h);
        outputs.append(hash, 0, amount, h, hash, hash, true);
        spends.append(hash, 0, hash);
        meta.writeBlock(h, 1700000000 + h, hash, hash, Array.from({ length: h - 99 }, () => hash));
    }
    for (const w of [outputs, spends, meta]) w.close();
}

// A work dir whose merge inputs were built by one completed concat.
function buildMergedWorkDir() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xchain-bulk-reuse-'));
    const dirs = Object.fromEntries(['dumps', 'parsed', 'merge'].map(n => [n, path.join(tmp, n)]));
    for (const d of Object.values(dirs)) fs.mkdirSync(d);
    for (const range of RANGES) writeWorker(dirs.parsed, range);
    const [outputs, spends, meta] = ['outputs', 'spends', 'meta'].map(n => path.join(dirs.merge, `all-${n}.dat`));
    const run = (args = ARGS) => {
        const lines = [];
        concatOrReuse(args, dirs, outputs, spends, meta, (phase, msg) => lines.push(msg));
        return lines.join('\n');
    };
    run();
    return { tmp, dirs, run, outputs, spends, meta };
}

function patchByte(filePath, offset, value) {
    const fd = fs.openSync(filePath, 'r+');
    try { fs.writeSync(fd, Buffer.from([value]), 0, 1, offset); } finally { fs.closeSync(fd); }
}

// Damage one artifact, rerun, and require a rebuild that restores its bytes.
function expectRebuild(work, target, damage, reason) {
    const intact = fs.readFileSync(target);
    damage(target);
    const log = work.run();
    expect(log).to.match(reason);
    expect(log).to.include('concatenating per-worker files');
    expect(fs.readFileSync(target).equals(intact)).to.equal(true);
}

describe('Regression (bulk-sync): rerun with intact concat artifacts', function () {
    let work;
    beforeEach(function () { work = buildMergedWorkDir(); });
    afterEach(function () { fs.rmSync(work.tmp, { recursive: true, force: true }); });

    it('skips the concat and leaves all three artifacts in place', function () {
        const files = [work.outputs, work.spends, work.meta];
        const inodes = files.map(f => fs.statSync(f).ino);
        const log = work.run();
        expect(log).to.include('concat skipped');
        expect(log).to.not.include('concatenating');
        expect(files.map(f => fs.statSync(f).ino)).to.deep.equal(inodes);
    });
});

describe('Regression (bulk-sync): rerun with a damaged all-meta.dat', function () {
    let work;
    beforeEach(function () { work = buildMergedWorkDir(); });
    afterEach(function () { fs.rmSync(work.tmp, { recursive: true, force: true }); });

    const shortenBy = (bytes) => (p) => fs.truncateSync(p, fs.statSync(p).size - bytes);

    it('rebuilds when the file is cut inside a block record', function () {
        expectRebuild(work, work.meta, shortenBy(10), /stale concat artifact.*all-meta\.dat/);
    });

    it('rebuilds when the file is cut at a block record boundary', function () {
        expectRebuild(work, work.meta, shortenBy(LAST_RECORD_BYTES), /stale concat artifact.*all-meta\.dat/);
    });

    it('rebuilds when bytes follow the last block record', function () {
        expectRebuild(work, work.meta, p => fs.appendFileSync(p, Buffer.alloc(7)), /stale concat artifact/);
    });

    it('rebuilds when a block height is out of sequence', function () {
        expectRebuild(work, work.meta, p => patchByte(p, 64 + 3, 7), /stale concat artifact/);
    });

    it('rebuilds when the header block count disagrees with its height range', function () {
        expectRebuild(work, work.meta, p => patchByte(p, 20, 5), /stale concat artifact.*does not cover heights/);
    });

    it('rebuilds when the header version is not the current one', function () {
        expectRebuild(work, work.meta, p => patchByte(p, 10, 9), /stale concat artifact/);
    });

    it('rebuilds when the header claims a fixed record size', function () {
        expectRebuild(work, work.meta, p => patchByte(p, 28, 113), /stale concat artifact/);
    });
});

describe('Regression (bulk-sync): rerun with a damaged fixed-record artifact', function () {
    let work;
    beforeEach(function () { work = buildMergedWorkDir(); });
    afterEach(function () { fs.rmSync(work.tmp, { recursive: true, force: true }); });

    it('rebuilds an all-outputs.dat whose record size is 0', function () {
        expectRebuild(work, work.outputs, p => patchByte(p, 28, 0), /stale concat artifact.*recordSize 0/);
    });

    it('rebuilds an all-spends.dat whose record size is 0', function () {
        expectRebuild(work, work.spends, p => patchByte(p, 28, 0), /stale concat artifact.*recordSize 0/);
    });

    it('rebuilds when a meta stream sits where all-outputs.dat belongs', function () {
        expectRebuild(work, work.outputs, p => fs.copyFileSync(work.meta, p), /stale concat artifact.*all-outputs\.dat/);
    });
});

// Tip mode checks only the start height, so the old artifacts stay valid by
// header after the chain has advanced.
const TIP_ARGS = { ...ARGS, to: null };

// Run the real parse phase, with each worker stubbed to write new output.
function reparse(work, ranges, { crash = false } = {}) {
    const runChild = async (script, argv) => {
        const range = ranges[Number(argv[1])];
        writeWorker(work.dirs.parsed, range, 7n);
        if (crash) throw new Error('worker died');
    };
    const dumps = ranges.map((range, i) => String(i));
    return phaseParse(TIP_ARGS, work.dirs, dumps, null, { log() {}, runChild });
}

function expectConcatFromNewParse(work, lastHeight) {
    const log = work.run(TIP_ARGS);
    expect(log).to.include('concatenating per-worker files');
    expect(fs.readFileSync(work.outputs).readUInt32LE(16)).to.equal(lastHeight);
}

describe('Regression (bulk-sync): concat artifacts left from an earlier parse', function () {
    let work;
    beforeEach(function () { work = buildMergedWorkDir(); });
    afterEach(function () { fs.rmSync(work.tmp, { recursive: true, force: true }); });

    it('rebuilds after a new parse in the same work dir', async function () {
        await reparse(work, [...RANGES, [104, 105]]);
        expectConcatFromNewParse(work, 105);
        expect(work.run(TIP_ARGS)).to.include('concat skipped');
    });

    it('rebuilds after a parse that stopped part way', async function () {
        const old = fs.readFileSync(work.outputs);
        const failed = await reparse(work, RANGES, { crash: true }).then(() => false, () => true);
        expect(failed).to.equal(true);
        expectConcatFromNewParse(work, 103);
        expect(fs.readFileSync(work.outputs).equals(old)).to.equal(false);
    });

    it('rebuilds artifacts that have no completed concat record', function () {
        fs.rmSync(path.join(work.dirs.merge, '.complete'), { force: true });
        expect(work.run()).to.include('concatenating per-worker files');
    });
});
