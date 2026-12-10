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
 **********************************************************************
 *
 * XChain UTXO Tracker - Bulk Sync Buffer Copy
 *
 * Record copies that stay correct in buffers larger than 4 GiB, where a
 * plain Buffer.copy offset would wrap.
 *
 ********************************************************************/

// Buffer.copy hands sourceStart, targetStart and length to its native binding as
// uint32, so in Node 22.23.4 an offset at or above 2^32 silently wraps.
const NATIVE_COPY_LIMIT = 2 ** 32

// Copies source[sourceStart, sourceEnd) into target at targetStart through views,
// so no absolute offset ever reaches the native binding (safe above 4 GiB).
function copyBytes(source, target, targetStart, sourceStart, sourceEnd) {
    const view = source.subarray(sourceStart, sourceEnd)
    if (targetStart + view.length > target.length) {
        throw new RangeError(`copyBytes: copy of ${view.length} bytes at ${targetStart} overruns a ${target.length}-byte target`)
    }
    target.set(view, targetStart)
    return view.length
}

// Runs a native Buffer.copy, refusing any offset or length that would wrap at 2^32.
function nativeCopy(source, target, targetStart = 0, sourceStart = 0, sourceEnd = source.length) {
    if (targetStart >= NATIVE_COPY_LIMIT) throw wrapError('targetStart', targetStart)
    if (sourceStart >= NATIVE_COPY_LIMIT) throw wrapError('sourceStart', sourceStart)
    if (sourceEnd - sourceStart >= NATIVE_COPY_LIMIT) throw wrapError('length', sourceEnd - sourceStart)
    return source.copy(target, targetStart, sourceStart, sourceEnd)
}

// Names the copy argument that would wrap at 2^32.
function wrapError(name, value) {
    return new RangeError(`nativeCopy: ${name} ${value} is at or above 2^32; Buffer.copy would wrap it, use copyBytes`)
}

module.exports = { copyBytes, nativeCopy, NATIVE_COPY_LIMIT }
