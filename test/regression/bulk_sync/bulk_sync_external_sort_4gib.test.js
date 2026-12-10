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

// Regression: externalSort with a sort-run buffer above 4 GiB.
//
// Node 22.23.4 passes Buffer.copy offsets to its native binding as uint32, so a
// run buffer over 4 GiB (2^26 records over 64 B, i.e. --ram-budget above
// 4096) copied records from offset (srcOff mod 2^32) and wrote corrupt runs.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect } = require('chai');

const { externalSort } = require('../../../src/bulk_sync/merger/external_sort');
const { nativeCopy, copyBytes } = require('../../../src/bulk_sync/merger/buffer_copy');

const GIB = 2 ** 30;
const REC = 1 << 20;                        // 1 MiB records keep the record count small
const KEY = 8;
const COUNT = Math.ceil(4.1 * GIB / REC);   // 4199 records, 4.1 GiB in one run
const TAIL = REC - 8;

// Whether this host can hold a 4.1 GiB run buffer and two 4.1 GiB files.
function bigRunUnsupported(dir) {
    if (os.totalmem() < 12 * GIB) return `totalmem ${(os.totalmem() / GIB).toFixed(1)} GiB < 12 GiB`;
    const st = fs.statfsSync(dir);
    if (st.bavail * st.bsize < 12 * GIB) return `free disk under 12 GiB at ${dir}`;
    return null;
}

// Writes a sparse input whose record i has key COUNT-1-i and tail tag i.
function writeReversedInput(file) {
    const fd = fs.openSync(file, 'w');
    try {
        fs.ftruncateSync(fd, COUNT * REC);
        const b = Buffer.alloc(8);
        for (let i = 0; i < COUNT; i++) {
            b.writeBigUInt64BE(BigInt(COUNT - 1 - i), 0);
            fs.writeSync(fd, b, 0, 8, i * REC);
            b.writeBigUInt64BE(BigInt(i), 0);
            fs.writeSync(fd, b, 0, 8, i * REC + TAIL);
        }
    } finally {
        fs.closeSync(fd);
    }
}

describe('externalSort above 4 GiB (Buffer.copy uint32 offset wrap)', function () {
    this.timeout(600000);
    let tmp;
    const keep = process.env.XCHAIN_TEST_KEEP_TMP === '1';

    before(function () {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xchain-sort-4gib-'));
    });
    after(function () {
        if (tmp && !keep) fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('sorts a single 4.1 GiB run without wrapping record offsets', async function () {
        const why = bigRunUnsupported(tmp);
        if (why) this.skip();

        const input = path.join(tmp, 'in.dat');
        const output = path.join(tmp, 'out.dat');
        writeReversedInput(input);

        const res = await externalSort({
            inputPath: input, outputPath: output, recordSize: REC, keySize: KEY,
            tmpDir: path.join(tmp, 'runs'), ramBudgetBytes: COUNT * REC, keepRuns: keep,
        });
        expect(res.runsCreated).to.equal(1);
        expect(fs.statSync(output).size).to.equal(COUNT * REC);

        const fd = fs.openSync(output, 'r');
        const b = Buffer.alloc(8);
        const bad = [];
        try {
            for (let j = 0; j < COUNT; j++) {
                fs.readSync(fd, b, 0, 8, j * REC);
                const key = Number(b.readBigUInt64BE(0));
                fs.readSync(fd, b, 0, 8, j * REC + TAIL);
                const tag = Number(b.readBigUInt64BE(0));
                if (key !== j || tag !== COUNT - 1 - j) bad.push(j);
            }
        } finally {
            fs.closeSync(fd);
        }
        expect(bad.length, `first bad output records: ${bad.slice(0, 5).join(',')}`).to.equal(0);
    });

    it('nativeCopy refuses an offset or length at or above 2^32', function () {
        const src = Buffer.from([1, 2, 3, 4]);
        const dst = Buffer.alloc(4);
        expect(() => nativeCopy(src, dst, 0, 2 ** 32, 2 ** 32 + 2)).to.throw(RangeError, /sourceStart/);
        expect(() => nativeCopy(src, dst, 2 ** 32, 0, 2)).to.throw(RangeError, /targetStart/);
        expect(() => nativeCopy(src, dst, 0, 0, 2 ** 32)).to.throw(RangeError, /length/);
        expect(nativeCopy(src, dst, 1, 1, 3)).to.equal(2);
        expect(copyBytes(src, dst, 0, 2, 4)).to.equal(2);
        expect([...dst]).to.deep.equal([3, 4, 3, 0]);
    });
});
