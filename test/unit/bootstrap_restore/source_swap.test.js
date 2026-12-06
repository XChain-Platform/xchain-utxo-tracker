/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md.
 *
 *********************************************************************/
'use strict'

const { expect } = require('chai')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { createHash, generateKeyPairSync, sign } = require('crypto')
const { validateBootstrapArchiveOrThrow } = require('../../../src/api.js')

const identity = { module: 'xchain-utxo-tracker', coin: 'bitcoin', network: 'mainnet' }
const digest = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

function tar(args) {
    const result = spawnSync('tar', args)
    if (result.status !== 0) throw new Error('fixture tar failed')
}

function buildWrapper(root, height) {
    const store = path.join(root, 'store')
    const stage = path.join(root, 'stage')
    fs.mkdirSync(store, { recursive: true })
    fs.mkdirSync(stage, { recursive: true })
    fs.writeFileSync(path.join(store, 'CURRENT'), 'MANIFEST-000001\n')
    fs.writeFileSync(path.join(store, 'MANIFEST-000001'), 'store')
    const inner = path.join(stage, 'data.tar.gz')
    tar(['-czf', inner, '-C', store, '.'])
    fs.writeFileSync(path.join(stage, 'data.sha256'), `${digest(inner)}  data.tar.gz\n`)
    fs.writeFileSync(path.join(stage, 'bootstrap.json'), JSON.stringify({
        format: 1, ...identity, height, created: '2026-12-04T00:00:00Z'
    }))
    const archive = path.join(root, 'wrapper.tar.gz')
    tar(['-czf', archive, '-C', stage, 'bootstrap.json', 'data.tar.gz', 'data.sha256'])
    return archive
}

describe('restore archive source stability', function () {
    let root
    beforeEach(function () {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'xchain-restore-swap-'))
    })
    afterEach(function () {
        delete process.env.UTXO_TRACKER_BOOTSTRAP_PUBKEY
        fs.rmSync(root, { recursive: true, force: true })
    })

    it('restores the signed staged bytes when the shared source is replaced', async function () {
        const genuine = buildWrapper(path.join(root, 'genuine'), 100)
        const forged = buildWrapper(path.join(root, 'forged'), 1)
        const { publicKey, privateKey } = generateKeyPairSync('ed25519')
        const pubkey = path.join(root, 'pubkey.pem')
        fs.writeFileSync(pubkey, publicKey.export({ type: 'spki', format: 'pem' }))
        process.env.UTXO_TRACKER_BOOTSTRAP_PUBKEY = pubkey
        fs.writeFileSync(`${genuine}.sig`, `v1 ed25519 ${sign(null,
            Buffer.from(digest(genuine), 'hex'), privateKey).toString('base64')}\n`)

        const originalCopy = fs.copyFileSync
        const originalStream = fs.createReadStream
        let swapped = false
        const swap = () => {
            if (swapped) return
            fs.renameSync(forged, genuine)
            swapped = true
        }
        fs.copyFileSync = function (source, destination, flags) {
            const result = originalCopy.call(fs, source, destination, flags)
            if (source === genuine) swap()
            return result
        }
        fs.createReadStream = function (source, options) {
            const stream = originalStream.call(fs, source, options)
            if (source === genuine) stream.once('end', swap)
            return stream
        }

        let result
        try {
            result = await validateBootstrapArchiveOrThrow(genuine, { identity })
            expect(swapped).to.equal(true)
            expect(result.meta.height).to.equal(100)
        } finally {
            fs.copyFileSync = originalCopy
            fs.createReadStream = originalStream
            if (result) fs.rmSync(result.tmpDir, { recursive: true, force: true })
        }
    })
})
