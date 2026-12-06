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
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash, randomBytes } = require('crypto');
const { spawnSync } = require('child_process');
const { ClassicLevel } = require('classic-level');

require('../../../src/api.js');
const { decompressPigz, tasks } = require('../../../src/api/compression.js');
const { handleRestoreFailure } = require('../../../src/bootstrap/bootstrap_recovery.js');
const { STAGING_DIR_NAME } = require('../../../src/bootstrap/staged_restore.js');

async function archiveOf(root, payloadBytes = 0) {
    const store = path.join(root, 'source-store');
    const db = new ClassicLevel(store, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
    await db.open();
    await db.put(Buffer.from('LAST_BLOCK_HEIGHT'), Buffer.from('a'));
    await db.put(Buffer.from('LAYOUT_VERSION'), Buffer.from('2'));
    if (payloadBytes > 0) await db.put(Buffer.from('BACKPRESSURE'), randomBytes(payloadBytes));
    await db.close();
    const archive = path.join(root, 'bootstrap.tar.gz');
    const packed = spawnSync('tar', ['-czf', archive, '-C', store, '.']);
    if (packed.status !== 0) throw new Error('tar failed building the archive fixture');
    const digest = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    fs.writeFileSync(archive + '.sha256', `${digest}  ${path.basename(archive)}\n`);
    return archive;
}

function writeShims(root, pigzBody, pvBody) {
    const shims = path.join(root, 'shims');
    fs.mkdirSync(shims);
    fs.writeFileSync(path.join(shims, 'pigz'), pigzBody, { mode: 0o755 });
    fs.writeFileSync(path.join(shims, 'pv'), pvBody, { mode: 0o755 });
    return shims;
}

function registerLateFailureTests(getFixture) {
    const failures = [
        ['pigz', '#!/bin/sh\ngzip "$@"\nexec 1>&-\nsleep 1\nexit 2\n', '#!/bin/sh\nexec cat\n'],
        ['pv', '#!/bin/sh\nexec gzip "$@"\n', '#!/bin/sh\ncat\nexec 1>&-\nsleep 1\nexit 1\n'],
    ];
    for (const [tool, pigzBody, pvBody] of failures) {
        it(`keeps the live store when ${tool} fails after tar exits`, async function () {
            const { root, live, savedPath } = getFixture();
            process.env.PATH = `${writeShims(root, pigzBody, pvBody)}${path.delimiter}${savedPath}`;
            const taskId = `late-${tool}`;
            tasks[taskId] = { progress: 0, filename: 'bootstrap.tar.gz' };
            let error;
            try { await decompressPigz(taskId, await archiveOf(root), live); }
            catch (err) { error = err; }
            expect(error, 'expected extraction to fail').to.be.instanceOf(Error);
            expect(error.message).to.include(tool);
            expect(error.preWipe).to.equal(true);
            expect(fs.readFileSync(path.join(live, 'LIVE_STORE_MARKER'), 'utf8')).to.equal('keep me');
            expect(fs.existsSync(path.join(live, STAGING_DIR_NAME))).to.equal(false);
            let relaunched = 0, failedLoud = 0;
            handleRestoreFailure({ tasks, taskId, error,
                failLoud: () => { failedLoud++; }, relaunch: () => { relaunched++; }, log: () => {} });
            expect(tasks[taskId].progress).to.equal(-1);
            expect([relaunched, failedLoud]).to.deep.equal([1, 0]);
        });
    }
}

function registerBackpressureTest(getFixture) {
    it('keeps the live store when pigz fails while a slow consumer has writes in flight', async function () {
        const { root, live, savedPath } = getFixture();
        const pigz = '#!/bin/sh\ngzip "$@" | head -c 4194304\nexit 2\n';
        const pv = `#!/usr/bin/env node
process.stdin.on('data', (chunk) => {
    process.stdin.pause();
    setTimeout(() => {
        if (process.stdout.write(chunk)) process.stdin.resume();
        else process.stdout.once('drain', () => process.stdin.resume());
    }, 20);
});
`;
        process.env.PATH = `${writeShims(root, pigz, pv)}${path.delimiter}${savedPath}`;
        const taskId = 'pigz-backpressure';
        tasks[taskId] = { progress: 0, filename: 'bootstrap.tar.gz' };
        let error;
        try { await decompressPigz(taskId, await archiveOf(root, 8 * 1024 * 1024), live); }
        catch (err) { error = err; }
        expect(error, 'expected extraction to fail').to.be.instanceOf(Error);
        expect(error.message).to.include('pigz');
        expect(error.preWipe).to.equal(true);
        expect(fs.readFileSync(path.join(live, 'LIVE_STORE_MARKER'), 'utf8')).to.equal('keep me');
        expect(fs.existsSync(path.join(live, STAGING_DIR_NAME))).to.equal(false);
        let relaunched = 0, failedLoud = 0;
        handleRestoreFailure({ tasks, taskId, error,
            failLoud: () => { failedLoud++; }, relaunch: () => { relaunched++; }, log: () => {} });
        expect(tasks[taskId].progress).to.equal(-1);
        expect([relaunched, failedLoud]).to.deep.equal([1, 0]);
    });
}

function registerSuccessfulRestoreTest(getFixture) {
    it('restores normally when every extraction process succeeds', async function () {
        const { root, live, savedPath } = getFixture();
        process.env.PATH = `${writeShims(root, '#!/bin/sh\nexec gzip "$@"\n',
            '#!/bin/sh\nexec cat\n')}${path.delimiter}${savedPath}`;
        const taskId = 'all-successful';
        tasks[taskId] = { progress: 0, filename: 'bootstrap.tar.gz' };
        await decompressPigz(taskId, await archiveOf(root), live);
        expect(fs.existsSync(path.join(live, 'LIVE_STORE_MARKER'))).to.equal(false);
        expect(fs.existsSync(path.join(live, 'CURRENT'))).to.equal(true);
        expect(fs.existsSync(path.join(live, STAGING_DIR_NAME))).to.equal(false);
    });
}

describe('bootstrap restore waits for every extraction process @regression', function () {
    let root, live, savedPath;

    beforeEach(function () {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-pipeline-'));
        live = path.join(root, 'live');
        fs.mkdirSync(live);
        fs.writeFileSync(path.join(live, 'LIVE_STORE_MARKER'), 'keep me');
        savedPath = process.env.PATH;
        process.env.BOOTSTRAP_RESTORE_ALLOW_UNSIGNED = '1';
    });

    afterEach(function () {
        process.env.PATH = savedPath;
        delete process.env.BOOTSTRAP_RESTORE_ALLOW_UNSIGNED;
        fs.rmSync(root, { recursive: true, force: true });
    });

    const getFixture = () => ({ root, live, savedPath });
    registerLateFailureTests(getFixture);
    registerBackpressureTest(getFixture);
    registerSuccessfulRestoreTest(getFixture);
});
