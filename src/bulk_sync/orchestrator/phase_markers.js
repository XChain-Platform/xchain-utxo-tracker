'use strict'

/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************/

const fs = require('fs')
const path = require('path')

const MARKER_VERSION = 1
const MARKER_NAME = '.complete'

function phaseMarkerPath(dir) {
    return path.join(dir, MARKER_NAME)
}

function markerIdentity(args) {
    return {
        version: MARKER_VERSION,
        network: args.network,
        from: args.from,
        to: args.to,
    }
}

function dumpCompleteMarker(args) {
    return { ...markerIdentity(args), phase: 'dump' }
}

function parseCompleteMarker(args, verification) {
    return {
        ...markerIdentity(args),
        phase: 'parse',
        verification: {
            chain: Boolean(verification && verification.chain),
            merkle: Boolean(verification && verification.merkle),
            firstHeight: verification && Number.isInteger(verification.firstHeight)
                ? verification.firstHeight : null,
            lastHeight: verification && Number.isInteger(verification.lastHeight)
                ? verification.lastHeight : null,
        },
    }
}

function parseStaleMarker() {
    return { version: MARKER_VERSION, phase: 'parse-stale' }
}

// The merge dir's record of whether its concat files were built from the current
// parse output. A parse marks it stale before any worker writes, so files from
// an earlier parse stay unusable even when this run stops before rebuilding.
function concatCompleteMarker() {
    return { version: MARKER_VERSION, phase: 'concat' }
}

function concatStaleMarker() {
    return { version: MARKER_VERSION, phase: 'concat-stale' }
}

function writePhaseMarker(dir, marker) {
    fs.mkdirSync(dir, { recursive: true })
    const target = phaseMarkerPath(dir)
    const temp = `${target}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(temp, JSON.stringify(marker) + '\n')
    fs.renameSync(temp, target)
}

function readPhaseMarker(dir, phase) {
    try {
        const marker = JSON.parse(fs.readFileSync(phaseMarkerPath(dir), 'utf8'))
        if (!marker || marker.version !== MARKER_VERSION || marker.phase !== phase) return null
        return marker
    } catch (_) {
        return null
    }
}

function markerMatchesRun(marker, args) {
    return marker && marker.network === args.network && marker.from === args.from && marker.to === args.to
}

function verificationCovers(marker, args) {
    const verified = marker && marker.verification
    if (!verified) return false
    if (args.verifyChain && !verified.chain) return false
    if (args.verifyMerkle && !verified.merkle) return false
    if (verified.chain) {
        if (!Number.isInteger(verified.firstHeight) || !Number.isInteger(verified.lastHeight)) return false
        if (verified.firstHeight !== args.from || verified.lastHeight < verified.firstHeight) return false
        if (args.to !== null && verified.lastHeight !== args.to) return false
    }
    return true
}

function requireResumeMarker(args, dirs) {
    const phase = args.skipParse ? 'parse' : 'dump'
    const dir = args.skipParse ? dirs.parsed : dirs.dumps
    const marker = readPhaseMarker(dir, phase)
    const clearHint = `clear ${args.out} and restart the bulk sync`
    if (!marker || !markerMatchesRun(marker, args)) {
        throw new Error(`cannot resume with --skip-${phase}: no matching ${phase} completion marker; ${clearHint}`)
    }
    if (phase === 'parse' && !verificationCovers(marker, args)) {
        throw new Error(`cannot resume with --skip-parse: saved verification is weaker than this run; ${clearHint}`)
    }
    return marker
}

module.exports = {
    concatCompleteMarker,
    concatStaleMarker,
    dumpCompleteMarker,
    parseCompleteMarker,
    parseStaleMarker,
    phaseMarkerPath,
    readPhaseMarker,
    requireResumeMarker,
    writePhaseMarker,
}
