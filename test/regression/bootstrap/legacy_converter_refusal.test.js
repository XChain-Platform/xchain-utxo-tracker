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
const { spawnSync } = require('child_process');

const SCRIPT = path.resolve(__dirname, '../../../src/bulk_sync/convert-bootstrap-to-classiclevel.sh');

describe('legacy bootstrap converter refusal @regression', function () {
    let root;

    beforeEach(function () {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-converter-'));
    });

    afterEach(function () {
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('refuses without arguments with rebuild guidance', function () {
        const result = spawnSync('bash', [SCRIPT], { encoding: 'utf8' });
        expect(result.status).to.equal(1);
        expect(result.stderr).to.include('layout 1');
        expect(result.stderr).to.include('bulk sync');
    });

    it('does not inspect or change any supplied path', function () {
        const source = path.join(root, 'source.tar.gz');
        const output = path.join(root, 'output.tar.gz');
        const work = path.join(root, 'work');
        fs.writeFileSync(source, 'not an archive');
        fs.mkdirSync(work);
        fs.writeFileSync(path.join(work, 'keep'), 'keep me');
        const result = spawnSync('bash', [SCRIPT, source, output, work], { encoding: 'utf8' });
        expect(result.status).to.equal(1);
        expect(result.stderr).to.include('cannot be converted');
        expect(fs.readFileSync(source, 'utf8')).to.equal('not an archive');
        expect(fs.readFileSync(path.join(work, 'keep'), 'utf8')).to.equal('keep me');
        expect(fs.existsSync(output)).to.equal(false);
    });
});
