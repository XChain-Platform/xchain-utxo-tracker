/* Copyright © 2025-2026 Dankest, LLC; SPDX-License-Identifier: AGPL-3.0-or-later */
'use strict'

const net = require('node:net')
const express = require('express')
const helmet = require('helmet')
const cors = require('cors')
const rateLimit = require('express-rate-limit')
const XChainUtxoTracker = require('../XChainUtxoTracker')
const { installObservability, getLogger } = require('../observability')
const { installUtxoTrackerMetrics } = require('../server/utxo_tracker_metrics')
const { createShutdown, createTrackerDrain } = require('../server/shutdown.js')
const { exitAfterFlush } = require('../server/exit_flush.js')
const concurrencyGate = require('../server/concurrency_gate.js')
const { parseCorsOrigin } = require('../server/cors_origin.js')
const { limitedHandler } = require('../server/rate_limit_log.js')
const { intKnob } = require('../config/env_int')
const serviceConfig = require('../config')
const memoryBudget = require('../store/memory_budget')
const { nodeReachabilityFields, isNodeRpcStale } = require('./sync_status.js')
const { resolveNodeTip } = require('../XChainUtxoTracker/catch_up_helpers.js')
const { registerRoutes } = require('./routes.js')
const { parsePageOpts } = require('./page_opts.js')
const { installAdminGuard } = require('./admin_guard.js')
const logger = getLogger()
const appTrackers = new WeakMap()
const appLoops = new WeakMap()
const JSON_BODY_LIMIT_BYTES = 100 * 1024
const DEFAULT_IN_FLIGHT_BODY_BYTES = 10 * 1024 * 1024

async function getUtxos(tracker, address, opts){
    return await tracker.getUtxosAddress(address, opts)
}

async function getFirstSeen(tracker, address){
    return await tracker.getFirstSeen(address)
}

// Return balance, with the height, tip hash and reorg count its rows were read at
async function getBalance(tracker, address){
    let utxos = await tracker.getUtxosAddress(address)
    let balance = 0n
    for (let nextUtxo of utxos) balance = balance + BigInt(nextUtxo.value)
    const { committedHeight, committedHash, reorgCount, mempoolEpoch, mempoolReconverged } = utxos
    return { balance: XChainUtxoTracker.satoshiToDecimalString(balance), committedHeight, committedHash, reorgCount, mempoolEpoch, mempoolReconverged }
}

async function getInfo(tracker, address){
    return await tracker.getBalanceInfo(address)
}

// Per-query freshness surface. UTXO/balance results are
// served from the last COMMITTED height, which can lag the node tip during
// catch-up or a reorg, so a caller (e.g. the encoder selecting inputs) can
// otherwise pick a UTXO from a view that is already stale without any signal
// on the response itself. Report the committed height, the cached node tip,
// the lag between them, and the synced verdict so callers can gate.
// Derived from a single LevelDB read plus the node tip the poll loop already
// caches, so it adds no per-query RPC. lag is null when nothing is indexed
// yet or the node tip is not yet known; callers must treat null as "unknown,
// do not assume fresh", never as lag 0.
// Also carries mempool_ready (block sync AND mempool reconvergence, the same
// pair REST gates X-Mempool-Ready on) and, while halted, the halt marker, so
// an RPC caller gates on the same facts a REST caller can. A caller that has
// already read the committed height (GET /status) passes it in to skip the
// second LevelDB read. A get_utxos page also passes readAt, the tip hash and
// reorg count read under the store lock with its rows.
async function getFreshnessMeta(tracker, knownCommittedHeight, readAt){
    let committedHeight = -1
    if (typeof knownCommittedHeight === 'number') committedHeight = knownCommittedHeight
    else { try { committedHeight = await tracker.db.getLastBlockHeight() } catch (e) {} }
    const rawTip = resolveNodeTip(tracker)
    const page = readAt || {}
    const freshness = XChainUtxoTracker.computeFreshness(committedHeight, rawTip, tracker.isSynced(), {
        mempoolReconverged: typeof page.mempoolReconverged === 'boolean' ? page.mempoolReconverged : tracker.isMempoolReconverged(),
        halted: !!tracker.halted,
        haltReason: tracker.haltReason,
        haltedAt: tracker.haltedAt,
        haltedHeight: tracker.haltedHeight,
        nodeHeightStale: isNodeRpcStale({ lastNodeRpcOkAt: tracker.lastNodeRpcOkAt })
    })
    // Non-null ({node_height, stored_height, since}) while the sync loop is waiting
    // out a node in initial block download whose tip is below our committed tip:
    // the tracker is deliberately not advancing and is not stalled. Read through a
    // guard so a probe answered before the tracker exists still returns a payload.
    freshness.node_catching_up = (tracker && tracker.nodeCatchingUp) || null
    // Whether the coin node is answering this tracker at all, and since when it
    // stopped. Reported, never gated on, for the reason node_height_stale is: a
    // restart cannot fix an upstream outage. A tracker whose node has NEVER answered
    // is otherwise indistinguishable here from a healthy one.
    const reach = nodeReachabilityFields(tracker)
    freshness.node_last_ok_at = reach.node_last_ok_at
    freshness.node_unreachable = reach.node_unreachable
    // The lifetime rollback counter, the same field get_sync_status publishes.
    // It is here because every get_utxos PAGE carries this object as its `sync`
    // sibling, and a paginating consumer compares consecutive pages to prove
    // they describe one snapshot. Height alone cannot: a rewind that re-applies
    // to the SAME height leaves tracker_height, lag and synced identical on both
    // pages while an early page's outpoint is already orphaned, so the consumer's
    // counter comparison (xchain-encoder/src/build/utxo_tracker.js snapshotDivergence)
    // was written against a field the producer never sent and could never fire.
    // Published as a number so a page that omits it still reads as an older
    // tracker rather than as a moved counter.
    freshness.reorg_count = (tracker && typeof tracker.reorgCount === 'number')
        ? tracker.reorgCount : undefined
    // A page's own count, read with its rows, wins over the live one a later rollback could move.
    if (typeof page.reorgCount === 'number') freshness.reorg_count = page.reorgCount
    if (freshness.reorg_count === undefined) delete freshness.reorg_count
    // Name the chain a page was read on: a same-height reorg keeps tracker_height and changes this
    // hash, and unlike reorg_count it survives a restart. Sent only when read with the rows.
    if (typeof page.committedHash === 'string') freshness.committed_hash = page.committedHash
    if (typeof page.mempoolEpoch === 'number') freshness.mempool_epoch = page.mempoolEpoch
    return freshness
}

// Stamp the freshness fields onto a REST response as headers, leaving the
// existing body shape untouched (additive, backward-compatible). X-Sync-Lag
// is omitted entirely when lag is unknown (null) rather than sent as a
// misleading 0.
async function setFreshnessHeaders(tracker, res, knownCommittedHeight, readAt){
    const f = await getFreshnessMeta(tracker, knownCommittedHeight, readAt)
    res.set('X-Tracker-Height', String(f.tracker_height))
    res.set('X-Node-Height', String(f.node_height))
    if (f.lag !== null) res.set('X-Sync-Lag', String(f.lag))
    res.set('X-Synced', String(f.synced))
    // The REST twin of sync.reorg_count: a same-height reorg between two pages
    // leaves X-Tracker-Height unchanged, and this count is what moves.
    if (typeof f.reorg_count === 'number') res.set('X-Reorg-Count', String(f.reorg_count))
    // The REST twin of sync.committed_hash: the chain a page's rows were read on.
    if (typeof f.committed_hash === 'string') res.set('X-Tracker-Tip-Hash', f.committed_hash)
    if (typeof f.mempool_epoch === 'number') res.set('X-Mempool-Epoch', String(f.mempool_epoch))
    return f
}

// 0 is refused because express-rate-limit blocks every request at a limit of 0.
function resolveRateLimitRpm(raw) {
    return intKnob('UTXO_TRACKER_RATE_LIMIT_RPM', raw, { fallback: 500, min: 1 })
}

function resolveTrustedPeers(raw) {
    if (typeof raw !== 'string') return null
    const peers = new net.BlockList()
    let count = 0
    for (const entry of raw.split(',').map((value) => value.trim()).filter(Boolean)) {
        const [address, rawPrefix, extra] = entry.split('/')
        const family = net.isIP(address)
        const maxPrefix = family === 4 ? 32 : 128
        const prefix = rawPrefix === undefined ? maxPrefix : (/^\d+$/.test(rawPrefix) ? Number(rawPrefix) : NaN)
        if (!family || extra !== undefined || prefix < 1 || prefix > maxPrefix) {
            logger.error("WARNING: UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS entry '" + entry + "' ignored")
            continue
        }
        peers.addSubnet(address, prefix, family === 4 ? 'ipv4' : 'ipv6')
        count++
    }
    if (count === 0) return null
    return (ip) => {
        const family = typeof ip === 'string' ? net.isIP(ip) : 0
        if (!family) return false
        const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
        return !!(mapped && peers.check(mapped[1], 'ipv4')) || peers.check(ip, family === 4 ? 'ipv4' : 'ipv6')
    }
}

function trustedPeerSkip(raw) {
    const isTrusted = resolveTrustedPeers(raw)
    return isTrusted ? (req) => isTrusted(req.ip) : () => false
}

function resolveServicePeerConfig(config) {
    return config.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS === undefined
        ? { ...config, UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS: serviceConfig.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS } : config
}

// Reject implausible depths that would trust client-written forwarding entries.
const MAX_TRUST_PROXY_HOPS = 10

// Express selects req.ip from the right of X-Forwarded-For by this proxy depth.
// A directly published tracker therefore defaults to 0 trusted hops.
function resolveTrustProxyHops(raw) {
    const hops = intKnob('UTXO_TRACKER_TRUST_PROXY_HOPS', raw, { fallback: 0, min: 0 })
    if (hops <= MAX_TRUST_PROXY_HOPS) return hops
    logger.error(
        "WARNING: UTXO_TRACKER_TRUST_PROXY_HOPS='" + raw + "' exceeds " + MAX_TRUST_PROXY_HOPS +
        ' hops; falling back to 0.')
    return 0
}

function installBaseMiddleware(app, config) {
    config.installUnmatchedRouteLabel(app)
    app.use(helmet())
    // The body parser is installed in createApp. Parse the CORS allowlist here.
    // Passing the raw comma-separated string would produce an invalid response header.
    app.use(cors({ origin: parseCorsOrigin(config.CORS_ORIGIN) }))
    // Keep the limiter key independent of caller-written forwarding entries.
    const trustProxyHops = resolveTrustProxyHops(config.UTXO_TRACKER_TRUST_PROXY_HOPS)
    app.set('trust proxy', trustProxyHops)
    // Limit every REST and JSON-RPC route per IP. Trusted service peers retain
    // the downstream concurrency caps but do not share one request budget.
    const rateLimitWindowMs = 60 * 1000
    const rateLimitRpm = resolveRateLimitRpm(config.UTXO_TRACKER_RATE_LIMIT_RPM)
    app.use(rateLimit({
        windowMs: rateLimitWindowMs,
        limit: rateLimitRpm,
        skip: trustedPeerSkip(config.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS),
        standardHeaders: true,
        legacyHeaders: false,
        validate: { xForwardedForHeader: trustProxyHops > 0 },
        handler: limitedHandler({
            service: 'UTXO tracker',
            name: 'per-IP',
            envVar: 'UTXO_TRACKER_RATE_LIMIT_RPM',
            limit: rateLimitRpm,
            windowMs: rateLimitWindowMs,
            message: { error: 'Too many requests', code: 'RATE_LIMITED' },
            log: (line) => logger.warn(line)
        })
    }))
}

// Global in-flight concurrency cap. The per-IP limiter in installBaseMiddleware
// keys on the client IP, so a stampede spread across thousands of distinct IPs never
// trips it while still driving unbounded concurrent LevelDB scans (an
// /utxos/:address read walks the address index). This caps how many
// requests are being served at any instant across ALL callers and sheds
// the excess with an immediate 429 instead of queueing it behind an
// already-saturated store. Override with
// UTXO_TRACKER_MAX_CONCURRENT_REQUESTS; 0 disables the cap.
//
// GET /status is the readiness probe Docker and the monitors poll, so it
// must stay answerable while the main gate sheds: a tracker that 429s its
// own healthcheck gets restarted instead of being allowed to shed. It gets
// a small private reserve rather than a blanket exemption, because it still
// does a LevelDB read and an uncapped exempt route is just where the
// stampede would move next.
function installConcurrencyGates(app, config) {
    // Must match exactly the set Express routes to the `/status` handler in
    // src/api/sync_status.js. Under the default routing options the app runs
    // with, a bare `app.get` also answers HEAD, a trailing slash, and any letter
    // case, so a stricter predicate here admits those variants on the MAIN gate while the handler
    // is wrapped in probeGate.hold(): hold() finds no slot under its own gate's
    // key, degrades to a pass-through, and the main slot is freed by the socket
    // 'close' leg while the LevelDB read is still running (item 7712). Same
    // root cause, second symptom: a HEAD healthcheck charged to the 100-slot
    // main cap can be shed with 429, which is the restart thrash the reserve
    // exists to prevent. Changing this route, adding a /status alias, or
    // enabling strict/case-sensitive routing means changing both sites.
    const probePath = /^\/status\/?$/i
    const isProbe = (req) => (req.method === 'GET' || req.method === 'HEAD') && probePath.test(req.path)
    const busyBody = { error: 'Server busy, retry shortly', code: 'SERVER_BUSY' }
    const probeGate = concurrencyGate.createConcurrencyGate({
        limit: concurrencyGate.resolveLimit(config.UTXO_TRACKER_MAX_CONCURRENT_PROBES, 16),
        retryAfter: 1,
        skip: (req) => !isProbe(req),
        body: busyBody
    })
    app.use(probeGate)
    const requestGate = concurrencyGate.createConcurrencyGate({
        limit: concurrencyGate.resolveLimit(config.UTXO_TRACKER_MAX_CONCURRENT_REQUESTS, 100),
        retryAfter: 1,
        skip: isProbe,
        body: busyBody
    })
    app.use(requestGate)
    return { probeGate, requestGate }
}

function installBodyByteGate(app, config) {
    const limit = intKnob('UTXO_TRACKER_MAX_IN_FLIGHT_BODY_BYTES', config.UTXO_TRACKER_MAX_IN_FLIGHT_BODY_BYTES,
        { fallback: DEFAULT_IN_FLIGHT_BODY_BYTES, min: 1 })
    const gate = concurrencyGate.createBodyByteGate({
        limit,
        maxBodyBytes: JSON_BODY_LIMIT_BYTES
    })
    app.use(gate)
}

// Prometheus /metrics plus a structured log shim, both DEFAULT OFF.
// Nothing is registered and no timer starts unless METRICS_ENABLED (and, for
// log shipping, LOG_SHIP_ENABLED + LOG_SHIP_URL) are set. Wired AFTER the
// rate limiter and concurrency gates on purpose: an enabled scrape endpoint
// sheds like every other route. The request-timing middleware hoists itself
// to the front of the stack so it still measures every request, including the
// middleware wired before it. See src/observability/README.md.
function installMetrics(app, tracker, config, gates) {
    let trackerVersion = ''
    try { trackerVersion = require('../../package.json').version } catch { /* version label is cosmetic */ }
    const observability = installObservability(app, {
        service: 'xchain-utxo-tracker', version: trackerVersion,
        coin: config.COIN || '', network: config.NETWORK || ''
    })
    // Sync-freshness heartbeat. Commit recency, halt state and reorg counters
    // live in get_sync_status / GET /status only, so a wedged or halted tracker
    // leaves no trace on the scrape and is undetectable if that polling rail
    // itself regresses. Registration is unconditional: the registry is always
    // built and only the /metrics route is gated, so the series exist even where
    // METRICS_ENABLED is off; their values come from a scrape-time collector, so
    // they are sampled only once something scrapes. See
    // src/server/utxo_tracker_metrics.js.
    installUtxoTrackerMetrics(observability, tracker, gates)
}

// Last middleware: body-parser failures (bad JSON, oversize body) and router
// param-decode failures (bad percent-escape) carry a 4xx status and would
// otherwise reach Express's default handler, which renders an HTML page with the
// stack and filesystem paths when NODE_ENV is unset. Answer every error with a
// bounded JSON body instead; client faults are not logged at error level.
function installErrorHandler(app) {
    // Express identifies an error handler by its four-argument arity.
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => {
        if (res.headersSent) return next(err)
        const isUriError = err instanceof URIError
        const status = Number.isInteger(err && err.status) && err.status >= 400 && err.status < 500
            ? err.status
            : (isUriError ? 400 : 500)
        if (status === 500) {
            logger.error('Unhandled API error: ' + (err && err.stack || err))
            return res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } })
        }
        const message = status === 413 ? 'Request body too large'
            : (isUriError ? 'Malformed URL parameter' : 'Malformed request')
        const code = err.type === 'entity.parse.failed' ? -32700 : -32600
        return res.status(status).json({ jsonrpc: '2.0', id: null, error: { code, message } })
    })
}

// Records the block loop each launch starts. The admin RPCs relaunch the loop and
// drop the promise they get back, so the shutdown drain reads the current one from
// here. Once shutdown has begun a relaunch is refused, since a loop started then
// would run on past the stores the drain is about to close.
function createLoopRecorder(launchTracker) {
    const recorder = { current: undefined, closing: false }
    recorder.launch = typeof launchTracker !== 'function' ? launchTracker : (tracker) => {
        if (recorder.closing) {
            logger.info('Shutdown in progress: not relaunching the tracker')
            return Promise.resolve()
        }
        recorder.current = launchTracker(tracker)
        return recorder.current
    }
    return recorder
}

function listen(app, tracker, loops, config) {
    const server = app.listen(config.UTXO_TRACKER_API_PORT, () => {
        logger.info('API listening on port ' + config.UTXO_TRACKER_API_PORT)
        logger.info(memoryBudget.describe(config.BULK_SYNC_RAM_BUDGET))
    })
    const drain = createTrackerDrain({ tracker, server, loopSettled: () => loops.current })
    const shutdown = createShutdown({
        drain: () => { loops.closing = true; return drain() },
        exit: (code, remainingMs, shouldExit) => exitAfterFlush(code, { timeoutMs: remainingMs, shouldExit }),
        forceExit: (code) => process.exit(code)
    })
    process.on('SIGTERM', () => shutdown('SIGTERM'))
    process.on('SIGINT', () => shutdown('SIGINT'))
}

function createApp(config){
    if (!config) {
        throw new TypeError('createApp requires config')
    }
    const tracker = config.tracker || (config.trackerFactory
        ? config.trackerFactory(config)
        : new XChainUtxoTracker(
            config.NETWORK, config.NODE_URL, config.NODE_PORT, config.NODE_USER,
            config.NODE_PASSWORD, config.DB_NAME, config.AUX_POW))
    if (!tracker) {
        throw new TypeError('createApp requires a tracker')
    }
    // Create the app
    const app = express()
    appTrackers.set(app, tracker)
    const loops = createLoopRecorder(config.launchTracker)
    appLoops.set(app, loops)
    installBaseMiddleware(app, config)
    // Reserve body bytes before parsing, then parse ahead of the request gates.
    installBodyByteGate(app, config)
    const bodyParse = concurrencyGate.splitBodyParser(express.json({ limit: JSON_BODY_LIMIT_BYTES }))
    app.use(bodyParse.parse)
    const { probeGate, requestGate } = installConcurrencyGates(app, config)
    app.use(bodyParse.raise)
    installMetrics(app, tracker, config, { request: requestGate, probe: probeGate })
    installAdminGuard(app, config)
    const routeContext = Object.freeze({
        app, tracker, probeGate, requestGate,
        getUtxos: (address, opts) => getUtxos(tracker, address, opts),
        getFirstSeen: (address) => getFirstSeen(tracker, address),
        getFirstSeenAt: (address) => tracker.getFirstSeenAt(address),
        // Wrap an injected reader's bare balance, so its freshness falls back to the live height.
        getBalance: config.getBalance ? async (address) => ({ balance: await config.getBalance(address) })
            : ((address) => getBalance(tracker, address)),
        getInfo: (address) => getInfo(tracker, address),
        parsePageOpts: (query) => parsePageOpts(query, config.MAX_PAGE_LIMIT),
        getFreshnessMeta: (height, readAt) => getFreshnessMeta(tracker, height, readAt),
        setFreshnessHeaders: (res, height, readAt) => setFreshnessHeaders(tracker, res, height, readAt),
        DB_NAME: config.DB_NAME,
        launchTracker: loops.launch,
        jsonRpcMethods: config.jsonRpcMethods
    })
    registerRoutes(routeContext)
    installErrorHandler(app)
    return app
}

//Start the tracker
async function startApi(config){
    config = resolveServicePeerConfig(config)
    const app = createApp(config)
    const tracker = appTrackers.get(app)
    const loops = appLoops.get(app)
    loops.launch(tracker)
    listen(app, tracker, loops, config)
}
module.exports = { parsePageOpts, createApp, startApi, resolveRateLimitRpm, resolveTrustProxyHops, resolveTrustedPeers, resolveServicePeerConfig, installBaseMiddleware, createLoopRecorder }
