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

const assert = require('assert')
const { EventEmitter } = require('events')
const fs = require('fs')
const path = require('path')
const sinon = require('sinon')
const {
    createBulkBoot,
    defaultProcessGroupAlive,
    defaultSignalChild,
    waitForProcessGroupExit
} = require('../../src/api/bulk_boot')
const { createShutdown, registerShutdownSignals } = require('../../src/server/shutdown')
const LevelUpStore = require('../../src/store/level_up_db.js')

const API_SRC = fs.readFileSync(path.join(__dirname, '../../src/api.js'), 'utf8')
const silentLog = { log(){}, warn(){}, error(){} }

function child(pid = 4242){
    const proc = new EventEmitter()
    proc.pid = pid
    return proc
}

async function flush(){
    await new Promise((resolve) => setImmediate(resolve))
}

describe('bulk-sync boot stop drain', function(){
    it('signals the detached process group, not only its leader', function(){
        if (process.platform === 'win32') this.skip()
        const originalKill = process.kill
        const calls = []
        process.kill = (pid, signal) => calls.push([pid, signal])
        try {
            defaultSignalChild(child(4242), 'SIGTERM')
        } finally {
            process.kill = originalKill
        }
        assert.deepStrictEqual(calls, [[-4242, 'SIGTERM']])
    })

    it('treats permission-denied probes as live groups and ESRCH as drained', function(){
        if (process.platform === 'win32') this.skip()
        const originalKill = process.kill
        const results = [null, 'EPERM', 'ESRCH']
        const calls = []
        process.kill = (pid, signal) => {
            calls.push([pid, signal])
            const code = results.shift()
            if (code) throw Object.assign(new Error(code), { code })
        }
        try {
            assert.strictEqual(defaultProcessGroupAlive(child(4242)), true)
            assert.strictEqual(defaultProcessGroupAlive(child(4242)), true)
            assert.strictEqual(defaultProcessGroupAlive(child(4242)), false)
        } finally {
            process.kill = originalKill
        }
        assert.deepStrictEqual(calls, [
            [-4242, 0],
            [-4242, 0],
            [-4242, 0]
        ])
    })
})

describe('bulk-sync boot stop drain', function(){
    it('polls until every process in the detached group has exited', async function(){
        const states = [true, true, false]
        const waits = []
        const proc = child()
        await waitForProcessGroupExit(proc, {
            isAlive(target){
                assert.strictEqual(target, proc)
                return states.shift()
            },
            wait(ms){ waits.push(ms) },
            pollMs: 7
        })
        assert.deepStrictEqual(waits, [7, 7])
    })
})

describe('bulk-sync boot stop drain', function(){
    it('waits for surviving descendants after leader exit before removing the target', async function(){
        const order = []
        const proc = child()
        let releaseDescendant
        const descendantExited = new Promise((resolve) => { releaseDescendant = resolve })
        const boot = createBulkBoot({
            dbPath: '/data/xchain-utxo-tracker',
            signalChild(target, signal){
                assert.strictEqual(target, proc)
                order.push('signal:' + signal)
            },
            waitForProcessGroup(target){
                assert.strictEqual(target, proc)
                order.push('wait-for-group')
                return descendantExited
            },
            removeDb(){ order.push('remove-db') },
            log: silentLog
        })
        const running = boot.trackChild(proc, (code, signal) =>
            new Error(signal || String(code))).catch(() => {})

        let drained = false
        const stopping = boot.stop().then(() => { drained = true })
        await flush()
        assert.deepStrictEqual(order, ['signal:SIGTERM'])
        assert.strictEqual(drained, false, 'the target must not be removed while its writer is alive')

        order.push('leader-exit')
        proc.emit('exit', null, 'SIGTERM')
        await flush()
        assert.deepStrictEqual(order, ['signal:SIGTERM', 'leader-exit', 'wait-for-group'])
        assert.strictEqual(drained, false, 'the target must not be removed while a descendant is alive')

        order.push('descendant-exit')
        releaseDescendant()
        await Promise.all([running, stopping])
        assert.deepStrictEqual(order, [
            'signal:SIGTERM',
            'leader-exit',
            'wait-for-group',
            'descendant-exit',
            'remove-db'
        ])
    })
})

describe('bulk-sync boot stop drain', function(){
    it('keeps a completed target and makes repeated stop calls idempotent', async function(){
        let signals = 0
        let removals = 0
        const proc = child()
        const boot = createBulkBoot({
            dbPath: '/data/xchain-utxo-tracker',
            signalChild(){ signals++ },
            removeDb(){ removals++ },
            log: silentLog
        })
        const running = boot.trackChild(proc)
        proc.emit('exit', 0, null)
        await running

        await Promise.all([boot.stop(), boot.stop()])
        assert.strictEqual(signals, 0)
        assert.strictEqual(removals, 0)
    })

    it('wakes the node-sync poll delay immediately when stop starts', async function(){
        const boot = createBulkBoot({
            dbPath: '/data/xchain-utxo-tracker',
            removeDb(){},
            log: silentLog
        })
        const delayed = boot.delay(60000)
        await boot.stop()
        assert.strictEqual(await delayed, false)
        assert.strictEqual(await boot.delay(60000), false)
    })
})

describe('bulk-sync boot stop drain', function(){
    it('reports a surviving process group as unclean without removing the target', async function(){
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const proc = child()
        const exits = []
        let removals = 0
        try {
            const boot = createBulkBoot({
                dbPath: '/data/xchain-utxo-tracker',
                signalChild(){ proc.emit('exit', null, 'SIGTERM') },
                waitForProcessGroup(){ return new Promise(() => {}) },
                removeDb(){ removals++ },
                log: silentLog
            })
            boot.trackChild(proc).catch(() => {})
            const shutdown = createShutdown({
                drain: () => boot.stop(),
                timeoutMs: 20,
                exit: (code) => exits.push(code),
                log: silentLog
            })

            shutdown('SIGTERM')
            await clock.tickAsync(0)
            assert.deepStrictEqual(exits, [])
            assert.strictEqual(removals, 0)

            await clock.tickAsync(20)
            assert.deepStrictEqual(exits, [1])
            assert.strictEqual(removals, 0)
        } finally {
            clock.restore()
        }
    })
})

describe('bulk-sync boot stop drain', function(){
    it('reports a failed interrupted-target cleanup as an unclean shutdown', async function(){
        const proc = child()
        const exits = []
        const boot = createBulkBoot({
            dbPath: '/data/xchain-utxo-tracker',
            signalChild(){ setImmediate(() => proc.emit('exit', null, 'SIGTERM')) },
            waitForProcessGroup(){},
            removeDb(){ throw new Error('permission denied') },
            log: silentLog
        })
        boot.trackChild(proc).catch(() => {})
        const shutdown = createShutdown({
            drain: () => boot.stop(),
            timeoutMs: 1000,
            exit: (code) => exits.push(code),
            log: silentLog
        })
        shutdown('SIGTERM')
        await flush()
        await flush()
        assert.deepStrictEqual(exits, [1])
    })

    it('installs removable boot signal listeners before the API handoff', function(){
        const proc = new EventEmitter()
        const seen = []
        const remove = registerShutdownSignals((signal) => seen.push(signal), proc)
        proc.emit('SIGTERM')
        proc.emit('SIGINT')
        remove()
        proc.emit('SIGTERM')
        assert.deepStrictEqual(seen, ['SIGTERM', 'SIGINT'])
    })

    it('spawns the orchestrator as a process group and wires the early drain', function(){
        assert.match(API_SRC, /detached:\s*process\.platform !== 'win32'/)
        assert.match(API_SRC, /createBulkBoot\(\{ dbPath: DB_PATH, workDir: BULK_SYNC_WORK_DIR \}\)/)
        assert.match(API_SRC, /registerShutdownSignals\(bootShutdown\)/)
        assert.match(API_SRC, /runBulkSyncIfEmpty\(bulkBoot\)/)
    })
})

function tempRoot(){
    return fs.mkdtempSync(path.join(require('os').tmpdir(), 'bulk-boot-'))
}

async function stopWith(options){
    const proc = child()
    const lines = []
    const boot = createBulkBoot({
        ...options,
        signalChild(){},
        waitForProcessGroup: () => Promise.resolve(),
        log: { log: (line) => lines.push(line), warn(){}, error(){} }
    })
    const running = boot.trackChild(proc).catch(() => {})
    const stopping = boot.stop()
    proc.emit('exit', null, 'SIGTERM')
    await Promise.all([running, stopping])
    return lines
}

function registerTargetRemovalTests(){
    it('removes the real target without a synchronous delete that blocks the hard-exit timer', async function(){
        const root = tempRoot()
        const dbPath = path.join(root, 'store')
        fs.mkdirSync(path.join(dbPath, 'nested'), { recursive: true })
        fs.writeFileSync(path.join(dbPath, 'nested', '000001.ldb'), 'x')
        const rmSync = sinon.spy(fs, 'rmSync')
        let ticks = 0
        const timer = setInterval(() => { ticks++ }, 1)
        try {
            await stopWith({ dbPath })
        } finally {
            clearInterval(timer)
            rmSync.restore()
        }
        assert.strictEqual(fs.existsSync(dbPath), true)
        assert.deepStrictEqual(fs.readdirSync(dbPath), [])
        assert.strictEqual(rmSync.called, false, 'the drain must not call the synchronous fs.rmSync')
        fs.rmSync(root, { recursive: true, force: true })
    })

    it('names a nested work directory as removed and an outside one as retained', async function(){
        const root = tempRoot()
        const dbPath = path.join(root, 'store')
        const workDir = path.join(dbPath, '_bulk-sync-work')
        const parsedFile = path.join(workDir, 'parsed', 'outputs-h00000000-h00000099.dat')
        fs.mkdirSync(path.dirname(parsedFile), { recursive: true })
        fs.writeFileSync(parsedFile, 'parsed')
        for (const file of ['CURRENT', 'LOCK', '000001.log']) fs.writeFileSync(path.join(dbPath, file), file)
        const nested = await stopWith({ dbPath, workDir })
        assert.strictEqual(nested.length, 2)
        assert.match(nested[1], /resumable work files retained in .*_bulk-sync-work$/)
        assert.strictEqual(fs.existsSync(parsedFile), true)
        for (const file of ['CURRENT', 'LOCK', '000001.log']) {
            assert.strictEqual(fs.existsSync(path.join(dbPath, file)), false)
        }

        const outsideWork = path.join(root, 'work')
        fs.mkdirSync(outsideWork)
        fs.writeFileSync(path.join(outsideWork, 'resume.dat'), 'resume')
        fs.writeFileSync(path.join(dbPath, 'CURRENT'), 'current')
        const outside = await stopWith({ dbPath, workDir: outsideWork })
        assert.match(outside[1], /resumable work files retained in .*work$/)
        assert.deepStrictEqual(fs.readdirSync(dbPath), [])
        assert.strictEqual(fs.existsSync(path.join(outsideWork, 'resume.dat')), true)
        const unnamed = await stopWith({ dbPath, removeDb(){} })
        assert.doesNotMatch(unnamed[1], /retained|work directory/)
        fs.rmSync(root, { recursive: true, force: true })
    })

    it('does not treat a sibling that shares the target name prefix as nested', async function(){
        const root = tempRoot()
        const dbPath = path.join(root, 'store')
        const lines = await stopWith({ dbPath, workDir: path.join(root, 'store-work'), removeDb(){} })
        assert.match(lines[1], /retained in .*store-work$/)
        fs.rmSync(root, { recursive: true, force: true })
    })
}

function registerClearedTargetStateTests(){
    it('keeps the cleared target openable as an empty LevelDB beside retained work', async function(){
        const root = tempRoot()
        const dbPath = path.join(root, 'store')
        const workFile = path.join(dbPath, '_bulk-sync-work', 'parsed', '.complete')
        fs.mkdirSync(path.dirname(workFile), { recursive: true })
        fs.writeFileSync(workFile, '{}')
        fs.writeFileSync(path.join(dbPath, 'CURRENT'), 'partial')
        await stopWith({ dbPath, workDir: path.join(dbPath, '_bulk-sync-work') })

        const store = new LevelUpStore('bulk-stop-empty-' + Date.now(), false)
        await store.createDatabase(dbPath)
        try {
            assert.strictEqual(await store.ensureLayoutVersion({ stamp: false }), 'empty')
            assert.strictEqual(fs.existsSync(workFile), true)
        } finally {
            await store.close()
            fs.rmSync(root, { recursive: true, force: true })
        }
    })

    it('treats a missing interrupted target as already clean', async function(){
        const root = tempRoot()
        const dbPath = path.join(root, 'absent')
        const lines = await stopWith({ dbPath, workDir: path.join(dbPath, '_bulk-sync-work') })
        assert.strictEqual(lines.length, 2)
        assert.strictEqual(fs.existsSync(dbPath), false)
        fs.rmSync(root, { recursive: true, force: true })
    })
}

describe('bulk-sync boot default target cleanup', function(){
    registerTargetRemovalTests()
    registerClearedTargetStateTests()
})
