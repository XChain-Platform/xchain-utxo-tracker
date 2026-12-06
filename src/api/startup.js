/* Copyright © 2025-2026 Dankest, LLC; SPDX-License-Identifier: AGPL-3.0-or-later */
'use strict'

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
const { discoverBridgeGateways, normalizeIp } = require('../config/bridge_gateways.js')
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
const LOOPBACK_TRUSTED_PEERS = '127.0.0.0/8,::1'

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

// Freshness must expose the committed view and lag so callers can reject stale or unknown input selections.
// Null lag means unknown, never zero; mempool readiness and halt state must match the REST gates.
// Callers may pass committed height or locked page metadata to avoid rereads without losing snapshot identity.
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
    // Non-null while initial block download leaves the node below our committed tip.
    // Guard access so probes answered before tracker creation still return a payload.
    freshness.node_catching_up = (tracker && tracker.nodeCatchingUp) || null
    // Report whether and since when the coin node is unreachable, but never gate on it.
    // A restart cannot fix an upstream outage, including a node that never answered.
    const reach = nodeReachabilityFields(tracker)
    freshness.node_last_ok_at = reach.node_last_ok_at
    freshness.node_unreachable = reach.node_unreachable
    // Every get_utxos page must expose the numeric rollback counter so consumers detect same-height snapshot changes.
    // Omission must remain distinguishable as an older tracker rather than a moved counter.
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

// Add freshness headers without changing the response body.
// Omit X-Sync-Lag when lag is unknown instead of reporting a misleading zero.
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
    return serviceConfig.resolveTrustedPeers(raw, (message) => logger.error(message))
}

function explicitlyTrustsAddress(raw, ip) {
    if (typeof raw !== 'string') return false
    return raw.split(',').map((entry) => entry.trim()).filter(Boolean).some((entry) => {
        const [address, prefix, extra] = entry.split('/')
        if (extra !== undefined || normalizeIp(address) !== ip) return false
        if (prefix === undefined) return true
        return (address.includes(':') && prefix === '128') || (!address.includes(':') && prefix === '32')
    })
}

function trustedPeerSkip(config) {
    const gateways = Array.isArray(config.UTXO_TRACKER_BRIDGE_GATEWAYS)
        ? config.UTXO_TRACKER_BRIDGE_GATEWAYS.map(normalizeIp).filter(Boolean)
        : discoverBridgeGateways()
    const gatewaySet = new Set(gateways)
    const defaulted = config.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS_DEFAULTED === true
    const raw = defaulted && gatewaySet.size === 0
        ? LOOPBACK_TRUSTED_PEERS : config.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS
    const isTrusted = resolveTrustedPeers(raw)
    const predicate = isTrusted ? (req) => {
        const ip = normalizeIp(req.ip)
        if (gatewaySet.has(ip) && !(defaulted === false && explicitlyTrustsAddress(raw, ip))) return false
        return isTrusted(ip)
    } : () => false
    predicate.configured = !!isTrusted
    return predicate
}

function resolveServicePeerConfig(config) {
    const supplied = config.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS !== undefined
    const gateways = Array.isArray(config.UTXO_TRACKER_BRIDGE_GATEWAYS)
        ? config.UTXO_TRACKER_BRIDGE_GATEWAYS : discoverBridgeGateways()
    const resolved = {
        ...config,
        UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS: supplied
            ? config.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS : serviceConfig.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS,
        UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS_DEFAULTED: supplied
            ? false : serviceConfig.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS_DEFAULTED,
        UTXO_TRACKER_BRIDGE_GATEWAYS: gateways
    }
    for (const key of [
        'UTXO_TRACKER_BODY_READ_TIMEOUT_MS',
        'UTXO_TRACKER_MAX_BODY_BYTES_PER_SOURCE',
        'UTXO_TRACKER_TRUSTED_BODY_BYTES_RESERVE'
    ]) {
        if (resolved[key] === undefined) resolved[key] = serviceConfig[key]
    }
    if (gateways.length) logger.info('Rate limiting bridge gateways: ' + gateways.join(', '))
    else if (resolved.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS_DEFAULTED) {
        logger.warn('Bridge gateway discovery found no address; service-peer trust is limited to loopback.')
    }
    if (supplied) {
        for (const gateway of gateways.map(normalizeIp)) {
            if (explicitlyTrustsAddress(resolved.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS, gateway)) {
                logger.warn('An exact trusted-peer entry explicitly exempts bridge gateway ' + gateway + '.')
            }
        }
    }
    return resolved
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
        skip: trustedPeerSkip(config),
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

// Cap concurrent store scans globally because per-IP limiting cannot stop distributed load; shed excess immediately.
// UTXO_TRACKER_MAX_CONCURRENT_REQUESTS overrides the cap, and zero disables it.
// Keep /status in a bounded private reserve so readiness survives shedding without uncapped database work.
function installConcurrencyGates(app, config) {
    // Probe detection must match Express routing: GET or HEAD, optional trailing slash, and case-insensitive /status.
    // A stricter predicate can enter both gates, release the main slot early, and shed readiness traffic.
    // Route aliases or strict or case-sensitive routing must update this predicate with the handler.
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
        { fallback: DEFAULT_IN_FLIGHT_BODY_BYTES, min: JSON_BODY_LIMIT_BYTES,
            warnSuffix: 'A smaller budget cannot admit one non-empty request body.' })
    const isTrusted = trustedPeerSkip(config)
    const maxBytesPerSource = intKnob('UTXO_TRACKER_MAX_BODY_BYTES_PER_SOURCE',
        config.UTXO_TRACKER_MAX_BODY_BYTES_PER_SOURCE,
        { fallback: Math.max(JSON_BODY_LIMIT_BYTES, Math.floor(limit / 8)), min: 0 })
    const configuredReserve = intKnob('UTXO_TRACKER_TRUSTED_BODY_BYTES_RESERVE',
        config.UTXO_TRACKER_TRUSTED_BODY_BYTES_RESERVE,
        { fallback: Math.floor(limit / 8), min: 0 })
    const gate = concurrencyGate.createBodyByteGate({
        limit,
        maxBodyBytes: JSON_BODY_LIMIT_BYTES,
        maxBytesPerSource,
        trustedReserveBytes: isTrusted.configured ? configuredReserve : 0,
        readTimeoutMs: intKnob('UTXO_TRACKER_BODY_READ_TIMEOUT_MS', config.UTXO_TRACKER_BODY_READ_TIMEOUT_MS,
            { fallback: 10000, min: 1 }),
        isTrusted
    })
    app.use(gate)
}

// Metrics and log shipping remain opt-in, and the scrape endpoint must stay behind rate and concurrency gates.
// Request timing hoists to the front so it includes middleware installed earlier.
function installMetrics(app, tracker, config, gates) {
    let trackerVersion = ''
    try { trackerVersion = require('../../package.json').version } catch { /* version label is cosmetic */ }
    const observability = installObservability(app, {
        service: 'xchain-utxo-tracker', version: trackerVersion,
        coin: config.COIN || '', network: config.NETWORK || ''
    })
    // Always register scrape-time commit recency, halt, and reorg metrics so status-poll failures cannot hide them.
    // Only /metrics exposure is gated; collection occurs when something scrapes.
    installUtxoTrackerMetrics(observability, tracker, gates)
}

// Last middleware must replace Express error pages, which can expose stacks and paths, with bounded JSON.
// Preserve parser and route-decode 4xx responses without logging client faults at error level.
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

// Track the loop replaced by admin relaunches so shutdown drains the current promise.
// Refuse relaunch after shutdown starts so no loop outlives the stores being closed.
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
    // Node's defaults let one slow client hold a request socket for five minutes.
    server.requestTimeout = 30 * 1000
    server.headersTimeout = 15 * 1000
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
