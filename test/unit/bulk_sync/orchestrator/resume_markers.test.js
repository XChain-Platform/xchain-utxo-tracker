'use strict'

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const { expect } = require('chai')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { resumeArgsForWorkDir } = require('../../../../src/bulk_sync/orchestrator/file_ops.js')
const { phaseDump, phaseParse } = require('../../../../src/bulk_sync/orchestrator/phases.js')
const {
    dumpCompleteMarker,
    parseCompleteMarker,
    readPhaseMarker,
    requireResumeMarker,
    writePhaseMarker,
} = require('../../../../src/bulk_sync/orchestrator/phase_markers.js')
const { verifyDumpChain } = require('../../../../src/bulk_sync/orchestrator.js')

function args(overrides = {}) {
    return {
        network: 'bitcoin-mainnet',
        from: 0,
        to: null,
        tipSafety: 12,
        chunkSize: 100,
        workers: 2,
        out: '/unused',
        skipDump: false,
        skipParse: false,
        verifyChain: true,
        verifyMerkle: true,
        ...overrides,
    }
}

function currentDat(filePath, magic = 'XCHNOUT2') {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, Buffer.from(magic, 'ascii'))
}

describe('bulk-sync phase completion markers @unit', function () {
    let root
    beforeEach(function () { root = fs.mkdtempSync(path.join(os.tmpdir(), 'bulk-markers-')) })
    afterEach(function () { fs.rmSync(root, { recursive: true, force: true }) })

    it('clears an unmarked work directory instead of resuming partial output', function () {
        const partial = path.join(root, 'parsed', 'outputs-h00000000-h00000099.dat')
        currentDat(partial)
        expect(resumeArgsForWorkDir(root, () => {})).to.deep.equal([])
        expect(fs.existsSync(root)).to.equal(false)
    })

    it('resumes a completed dump by rerunning parse', function () {
        const dumps = path.join(root, 'dumps')
        writePhaseMarker(dumps, dumpCompleteMarker(args()))
        expect(resumeArgsForWorkDir(root, () => {})).to.deep.equal(['--skip-dump'])
    })

    it('resumes a completed current-format parse and rejects an old format', function () {
        const parsed = path.join(root, 'parsed')
        const output = path.join(parsed, 'outputs-h00000000-h00000099.dat')
        currentDat(output)
        writePhaseMarker(parsed, parseCompleteMarker(args(), {
            chain: true, merkle: true, firstHeight: 0, lastHeight: 99,
        }))
        expect(resumeArgsForWorkDir(root, () => {})).to.deep.equal(['--skip-parse'])

        currentDat(output, 'XCHNOUT1')
        expect(resumeArgsForWorkDir(root, () => {})).to.deep.equal([])
        expect(fs.existsSync(root)).to.equal(false)
    })

    it('writes phase markers only after each phase completes', async function () {
        const runArgs = args({ out: root })
        const dirs = { dumps: path.join(root, 'dumps'), parsed: path.join(root, 'parsed'), merge: path.join(root, 'merge') }
        fs.mkdirSync(dirs.dumps, { recursive: true })
        const xdmp = path.join(dirs.dumps, 'blocks-0-99.xdmp')
        const io = {
            log(){},
            async runChild(script) {
                if (script.endsWith('dump.js')) fs.writeFileSync(xdmp, 'dump')
            },
        }

        expect(await phaseDump(runArgs, dirs, io)).to.deep.equal([xdmp])
        expect(readPhaseMarker(dirs.dumps, 'dump')).to.include({ phase: 'dump', network: 'bitcoin-mainnet' })
        const verified = { chain: true, merkle: true, firstHeight: 0, lastHeight: 99 }
        await phaseParse(runArgs, dirs, [xdmp], verified, io)
        expect(readPhaseMarker(dirs.parsed, 'parse').verification).to.deep.equal(verified)
        expect(fs.existsSync(dirs.dumps)).to.equal(false)
    })
})

describe('bulk-sync parse marker invalidation @unit', function () {
    let root
    beforeEach(function () { root = fs.mkdtempSync(path.join(os.tmpdir(), 'bulk-parse-marker-')) })
    afterEach(function () { fs.rmSync(root, { recursive: true, force: true }) })

    it('invalidates a stale parse marker before a worker starts writing', async function () {
        const runArgs = args({ out: root })
        const dirs = { dumps: path.join(root, 'dumps'), parsed: path.join(root, 'parsed'), merge: path.join(root, 'merge') }
        const xdmp = path.join(dirs.dumps, 'blocks-0-99.xdmp')
        writePhaseMarker(dirs.parsed, parseCompleteMarker(runArgs, null))

        await phaseParse(runArgs, dirs, [xdmp], null, {
            log(){},
            async runChild() {
                expect(readPhaseMarker(dirs.parsed, 'parse')).to.equal(null)
            },
        })
    })

    it('leaves no parse completion marker when a worker fails', async function () {
        const runArgs = args({ out: root })
        const dirs = { dumps: path.join(root, 'dumps'), parsed: path.join(root, 'parsed'), merge: path.join(root, 'merge') }
        const xdmp = path.join(dirs.dumps, 'blocks-0-99.xdmp')
        writePhaseMarker(dirs.parsed, parseCompleteMarker(runArgs, null))
        let failure

        try {
            await phaseParse(runArgs, dirs, [xdmp], null, {
                log(){},
                async runChild() { throw new Error('interrupted parse') },
            })
        } catch (error) {
            failure = error
        }

        expect(failure).to.have.property('message', 'interrupted parse')
        expect(readPhaseMarker(dirs.parsed, 'parse')).to.equal(null)
    })
})

describe('bulk-sync dump-free verification resume @unit', function () {
    let root
    beforeEach(function () { root = fs.mkdtempSync(path.join(os.tmpdir(), 'bulk-verify-resume-')) })
    afterEach(function () { fs.rmSync(root, { recursive: true, force: true }) })

    it('accepts an equally strict parse marker when dumps were consumed', function () {
        const runArgs = args({ out: root, skipParse: true })
        const dirs = { parsed: path.join(root, 'parsed'), dumps: path.join(root, 'dumps') }
        writePhaseMarker(dirs.parsed, parseCompleteMarker(runArgs, {
            chain: true, merkle: true, firstHeight: 0, lastHeight: 99,
        }))
        const marker = requireResumeMarker(runArgs, dirs)
        expect(() => verifyDumpChain(runArgs, [], marker)).not.to.throw()
        expect(verifyDumpChain(runArgs, [], marker)).to.deep.equal(marker.verification)
    })

    it('refuses missing, mismatched, or weaker parse verification markers', function () {
        const runArgs = args({ out: root, skipParse: true })
        const dirs = { parsed: path.join(root, 'parsed'), dumps: path.join(root, 'dumps') }
        expect(() => requireResumeMarker(runArgs, dirs)).to.throw(/no matching parse completion marker/)

        writePhaseMarker(dirs.parsed, parseCompleteMarker(runArgs, {
            chain: true, merkle: false, firstHeight: 0, lastHeight: 99,
        }))
        expect(() => requireResumeMarker(runArgs, dirs)).to.throw(/saved verification is weaker/)

        writePhaseMarker(dirs.parsed, parseCompleteMarker(args({ network: 'litecoin-mainnet' }), {
            chain: true, merkle: true, firstHeight: 0, lastHeight: 99,
        }))
        expect(() => requireResumeMarker(runArgs, dirs)).to.throw(/no matching parse completion marker/)
    })
})
