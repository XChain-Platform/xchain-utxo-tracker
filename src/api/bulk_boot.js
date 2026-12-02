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
 * XChain UTXO Tracker - interruptible bulk-sync boot
 *
 * The bulk-sync loader writes LAST_BLOCK_HEIGHT last. If its process tree is
 * killed by the container runtime, the next boot sees the partial target as
 * empty and the loader then refuses to overlay it. This controller lets the
 * API entry point own the child process tree and restore an interrupted target
 * to the empty state. The cleanup removes the target's contents while keeping
 * a nested resumable work directory and the target mount point itself.
 *
 ********************************************************************/

const fs = require('fs')
const path = require('path')

const PROCESS_GROUP_POLL_MS = 25

function assertSafeDbPath(dbPath){
    if (typeof dbPath !== 'string' || !path.isAbsolute(dbPath)
        || path.dirname(dbPath) === dbPath) {
        throw new TypeError('bulk boot requires a non-root absolute dbPath')
    }
}

function defaultSignalChild(child, signal){
    if (!child) return
    if (process.platform !== 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
        try {
            process.kill(-child.pid, signal)
            return
        } catch (err) {
            if (!err || err.code !== 'ESRCH') throw err
        }
    }
    if (typeof child.kill === 'function') child.kill(signal)
}

function defaultProcessGroupAlive(child){
    if (process.platform === 'win32' || !child
        || !Number.isInteger(child.pid) || child.pid <= 0) return false
    try {
        process.kill(-child.pid, 0)
        return true
    } catch (err) {
        if (err && err.code === 'ESRCH') return false
        if (err && err.code === 'EPERM') return true
        throw err
    }
}

function isInside(parent, child){
    const rel = path.relative(parent, child)
    return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

// The removal is asynchronous so the shutdown hard-exit timer can still fire
// while a large store is being deleted.
async function removeTargetContents(dbPath, workDir){
    const target = path.resolve(dbPath)
    const nestedWork = workDir && isInside(target, workDir)
        ? path.relative(target, workDir).split(path.sep)[0]
        : null
    let entries
    try {
        entries = await fs.promises.readdir(target)
    } catch (err) {
        if (err && err.code === 'ENOENT') return
        throw err
    }
    await Promise.all(entries
        .filter((entry) => entry !== nestedWork)
        .map((entry) => fs.promises.rm(path.join(target, entry), { recursive: true, force: true })))
}

function interruptedTargetNote(state){
    if (!state.workDir) return `removed interrupted target contents from ${state.dbPath}`
    if (isInside(state.dbPath, state.workDir)) {
        return `removed interrupted target contents from ${state.dbPath}; ` +
            `resumable work files retained in ${state.workDir}`
    }
    if (path.resolve(state.dbPath) === state.workDir) {
        return `removed interrupted target contents from ${state.dbPath}, including the work directory contents; ` +
            'the next boot starts the bulk sync over'
    }
    return `removed interrupted target contents from ${state.dbPath}; resumable work files retained in ${state.workDir}`
}

function pause(ms){
    return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForProcessGroupExit(child, {
    isAlive = defaultProcessGroupAlive,
    wait = pause,
    pollMs = PROCESS_GROUP_POLL_MS
} = {}){
    while (isAlive(child)) await wait(pollMs)
}

function createDelayGate(isStopping){
    const waiters = new Set()
    return {
        wait(ms){
            if (isStopping()) return Promise.resolve(false)
            return new Promise((resolve) => {
                const waiter = {
                    timer: setTimeout(() => {
                        waiters.delete(waiter)
                        resolve(true)
                    }, ms),
                    resolve
                }
                waiters.add(waiter)
            })
        },
        wake(){
            for (const waiter of waiters) {
                clearTimeout(waiter.timer)
                waiter.resolve(false)
            }
            waiters.clear()
        }
    }
}

function trackChild(state, child, exitError){
    if (!child || typeof child.once !== 'function') {
        throw new TypeError('bulk boot requires a child-process-like value')
    }
    if (state.active) throw new Error('bulk boot already has an active child')
    if (state.stopping) {
        state.signal(child, 'SIGTERM')
        return Promise.reject(new Error('bulk boot stopped before child start'))
    }

    const record = { child, settled: false, promise: null }
    record.promise = new Promise((resolve, reject) => {
        const finish = (err) => {
            if (record.settled) return
            record.settled = true
            if (state.active === record) state.active = null
            if (err) reject(err)
            else resolve()
        }
        child.once('exit', (code, childSignal) => {
            if (code === 0) finish()
            else finish(exitError
                ? exitError(code, childSignal)
                : new Error(childSignal ? `child killed by ${childSignal}` : `child exited with code ${code}`))
        })
        child.once('error', finish)
    })
    state.active = record
    return record.promise
}

function stopBulkBoot(state){
    if (state.stopPromise) return state.stopPromise
    state.stopping = true
    state.delays.wake()
    const interrupted = state.active && !state.active.settled ? state.active : null
    state.stopPromise = (async () => {
        if (!interrupted) return
        state.logger.log('[bulk-sync] stop requested; terminating orchestrator process group')
        state.signal(interrupted.child, 'SIGTERM')
        try { await interrupted.promise } catch (_) {}
        await state.waitForGroup(interrupted.child)
        await state.cleanup()
        state.logger.log(`[bulk-sync] ${interruptedTargetNote(state)}`)
    })()
    return state.stopPromise
}

/**
 * Track the mutable part of bulk-sync boot so SIGTERM can drain it.
 *
 * @param {object} opts
 * @param {string} opts.dbPath final LevelDB directory
 * @param {string} [opts.workDir] bulk-sync work directory, named in the stop log
 * @param {function} [opts.signalChild] process-tree signal seam
 * @param {function} [opts.waitForProcessGroup] process-group drain seam
 * @param {function} [opts.removeDb] interrupted-target cleanup seam
 * @param {object} [opts.log] console-shaped logger
 */
function createBulkBoot({ dbPath, workDir, signalChild, waitForProcessGroup, removeDb, log } = {}){
    assertSafeDbPath(dbPath)
    const resolvedWorkDir = typeof workDir === 'string' && path.isAbsolute(workDir) ? path.resolve(workDir) : null
    const state = {
        dbPath,
        workDir: resolvedWorkDir,
        signal: signalChild || defaultSignalChild,
        waitForGroup: waitForProcessGroup || waitForProcessGroupExit,
        cleanup: removeDb || (() => removeTargetContents(dbPath, resolvedWorkDir)),
        logger: log || console,
        active: null,
        stopping: false,
        stopPromise: null,
        delays: null
    }
    state.delays = createDelayGate(() => state.stopping)

    return {
        delay: (ms) => state.delays.wait(ms),
        trackChild: (child, exitError) => trackChild(state, child, exitError),
        stop: () => stopBulkBoot(state),
        get stopping(){ return state.stopping },
        get child(){ return state.active && state.active.child }
    }
}

module.exports = {
    createBulkBoot,
    defaultProcessGroupAlive,
    defaultSignalChild,
    waitForProcessGroupExit
}
