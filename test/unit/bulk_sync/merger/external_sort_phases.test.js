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

// The merge phase logs a sort only on its sort-done and merge-done progress
// events. externalSort never emitted either, so both sorts ran silent; these
// tests pin the event order and drive the phase's own listener.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect } = require('chai');

const { externalSort } = require('../../../../src/bulk_sync/merger/external_sort');
const { logSortTransitions } = require('../../../../src/bulk_sync/orchestrator/phases');

const REC = 16;
const KEY = 4;
const COUNT = 10;
const HEADER = 8;

// Writes a header plus COUNT records whose keys run in reverse order.
function writeInput(file) {
    const buf = Buffer.alloc(HEADER + COUNT * REC);
    for (let i = 0; i < COUNT; i++) buf.writeUInt32BE(COUNT - 1 - i, HEADER + i * REC);
    fs.writeFileSync(file, buf);
}

describe('externalSort progress phases', function () {
    let tmp;

    beforeEach(function () {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xchain-sort-phases-'));
        writeInput(path.join(tmp, 'in.dat'));
    });
    afterEach(function () {
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    // Sorts the fixture in runs of four records, passing every event to onProgress.
    function sortFixture(onProgress) {
        return externalSort({
            inputPath: path.join(tmp, 'in.dat'), outputPath: path.join(tmp, 'out.dat'),
            headerSize: HEADER, recordSize: REC, keySize: KEY,
            tmpDir: path.join(tmp, 'runs'), ramBudgetBytes: 4 * REC, onProgress,
        });
    }

    it('emits sort-done after the last run and merge-done once the output is closed', async function () {
        const events = [];
        const outPath = path.join(tmp, 'out.dat');
        const res = await sortFixture((ev) => {
            events.push({ ...ev, outBytes: fs.existsSync(outPath) ? fs.statSync(outPath).size : -1 });
        });

        expect(events.map(e => e.phase)).to.deep.equal(
            ['start', 'run', 'run', 'run', 'sort-done', 'merge-start', 'merge-done', 'done']);
        const sortDone = events.find(e => e.phase === 'sort-done');
        expect(sortDone).to.include({ runs: 3, totalRecords: COUNT });
        const mergeDone = events.find(e => e.phase === 'merge-done');
        expect(mergeDone).to.include({ runs: 3, totalRecords: COUNT, bytesOut: COUNT * REC });
        expect(mergeDone.outBytes).to.equal(res.bytesOut);
    });

    it('drives the merge phase listener to log both transitions', async function () {
        const lines = [];
        await sortFixture(logSortTransitions('outputs', (tag, msg) => lines.push(`${tag}|${msg}`)));

        expect(lines).to.have.length(2);
        expect(lines[0]).to.equal('MERGE|  sort outputs: sort-done {"phase":"sort-done","runs":3,"totalRecords":10}');
        expect(lines[1]).to.match(/^MERGE\| {2}sort outputs: merge-done \{.*"bytesOut":160\}$/);
    });
});
