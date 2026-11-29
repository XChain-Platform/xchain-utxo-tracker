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
 * XChain UTXO Tracker - global in-flight concurrency gate
 *
 * The per-IP rate limiter in front of this bounds how fast ONE client may
 * ask; it says nothing about how many distinct clients arrive at once. A
 * distinct-IP stampede (scrapers rotating exit nodes, a botnet, a launch-day
 * link) stays under every per-IP bucket while saturating the LevelDB read
 * path and every event-loop slot, so the service degrades into timeouts for
 * everybody instead of refusing the excess. This gate counts requests actually in
 * flight process-wide and answers the (cap+1)th with an immediate 429 +
 * Retry-After no matter which IP it came from.
 *
 * Shed, do not queue. A queued request still holds the caller's socket, hides
 * the overload from its retry logic, and by the time it runs the client has
 * usually given up and re-asked - which is how a stampede compounds. Same
 * reasoning as the xchain-sync snapshot semaphore, which answers a
 * saturated snapshot cap itself rather than waiting for a slot.
 *
 ********************************************************************/

'use strict';

// The one strict numeric reader (see src/config/env_int.js for why parseInt is not it).
const { readInt } = require('../config/env_int');
const { getLogger } = require('../observability');
const logger = getLogger();
const BODY_RESERVATION = Symbol('bodyByteReservation');

// Parse a cap from the environment. A missing or unparseable value keeps the
// caller's default (fail-safe: a typo must not silently remove the cap), and
// anything <= 0 disables the gate outright as the operator escape hatch.
//
// The whole trimmed string is validated BEFORE that escape hatch, because
// parseInt reads a numeric prefix: '0oops' and '0.5' both parsed to 0, which
// Number.isFinite accepts, so the hatch fired and a typo disabled admission
// control (item 7713), the exact opposite of the fail-safe promised above.
function resolveLimit(rawValue, defaultLimit){
    const fallback = defaultLimit > 0 ? defaultLimit : 0;
    const read = readInt(rawValue);
    if(read.absent) return fallback;
    if(read.value === null){
        logger.error(
            `WARNING: concurrency cap '${rawValue}' is not an integer; keeping the default of ${fallback}. ` +
            'Set the cap to 0 to disable the gate deliberately.');
        return fallback;
    }
    return read.value > 0 ? read.value : 0;
}

function createGateMiddleware(limit, retryAfter, skip, body, state, SLOT){
    return function concurrencyGate(req, res, next){
        if(limit <= 0 || skip(req)) return next();

        if(state.inFlight >= limit){
            state.shed++;
            res.setHeader('Retry-After', String(retryAfter));
            res.status(429).json(typeof body === 'function' ? body(req) : body);
            return;
        }

        state.inFlight++;
        let released = false;
        const release = () => {
            if(released) return;
            released = true;
            state.inFlight--;
        };
        // work: promises registered through track() that the slot must outlive.
        // tail: settles when the last JSON-RPC method call on this slot is done,
        // so trackMethods can run a batch's entries one at a time.
        const slot = { release, claimed: false, work: [], tail: Promise.resolve() };
        req[SLOT] = slot;

        // 'finish' fires on a fully-sent response; 'close' on a client abort or
        // a handler that never answers. Whichever lands first frees the slot,
        // and the guard makes the pair idempotent (both fire on a normal
        // response). Without the 'close' leg an aborted request would leak its
        // slot permanently and the gate would ratchet shut on a live service.
        //
        // The socket lifetime is NOT the work lifetime, though. Express never
        // awaits an async handler, so a client that hangs up mid-read frees its
        // slot here while the LevelDB scan behind it runs on: abort-spam then
        // admits work past the cap while in_flight reads zero. A handler wrapped
        // in hold() claims its slot and answers for it itself, which leaves
        // these legs as the anti-leak path for whatever nobody wrapped.
        const releaseIfUnclaimed = () => { if(!slot.claimed) release(); };
        res.on('finish', releaseIfUnclaimed);
        res.on('close', releaseIfUnclaimed);

        next();
    };
}

/**
 * Bind a handler's slot to the WORK instead of to the socket.
 *
 * The wrapped handler owns its slot from entry until its promise settles, so
 * an aborted request keeps counting against the cap for exactly as long as
 * its backend read is still running. A request with no slot (gate disabled
 * by a cap <= 0, or exempted by `skip`) is passed straight through, so
 * wrapping is safe on every route the gate may or may not have admitted.
 *
 * The slot is also held until every promise registered through track() has
 * settled, so work the handler started but did not await still counts. The
 * response can therefore go out before the slot is freed; that is intended.
 *
 * @param {function} handler Express handler or middleware.
 * @returns {function} The handler, holding its slot until it and its tracked work settle.
 */
function createHold(handler, SLOT){
    return async function heldHandler(req, res, next){
        const slot = req[SLOT];
        if(!slot) return handler(req, res, next);
        slot.claimed = true;
        try {
            return await handler(req, res, next);
        } finally {
            // Drain tracked work, including any registered while draining;
            // allSettled keeps a failed read from escaping the hold.
            while(slot.work.length) await Promise.allSettled(slot.work.splice(0));
            slot.release();
        }
    };
}

/**
 * Register work on the request's slot so hold() keeps the slot until it settles.
 *
 * For work a handler starts but never awaits, such as the JSON-RPC router's
 * id-less batch entries. A request with no slot under this gate passes through.
 *
 * @param {object}  req     The Express request the work belongs to.
 * @param {Promise} promise The work.
 * @returns {Promise} The same promise, unchanged.
 */
function trackWork(req, promise, SLOT){
    const slot = req && req[SLOT];
    if(slot) slot.work.push(promise);
    return promise;
}

/**
 * Copy a JSON-RPC method table so every call is tracked on its request's slot.
 *
 * Methods are called as fn(params, { req, res }), the express-json-rpc-router
 * shape. The async wrapper turns a synchronous throw into a rejection, and
 * `this` stays the original table, as the router would bind it.
 *
 * @param {object} methods Method name to handler.
 * @returns {object} The same keys, each function wrapped.
 */
function trackMethodTable(methods, SLOT){
    // No prototype: the router looks methods up without an own-property check,
    // so inherited names (constructor, toString) would otherwise run untracked.
    const tracked = Object.create(null);
    for(const [name, fn] of Object.entries(methods)){
        tracked[name] = typeof fn === 'function'
            ? (params, raw) => {
                const req = raw && raw.req;
                const slot = req && req[SLOT];
                // No slot (gate off or request exempt): nothing to bound, run at once.
                if(!slot) return trackWork(req, (async () => fn.call(methods, params, raw))(), SLOT);
                // One slot is one unit of read concurrency. The router starts every
                // batch entry at once, so without this a 20-entry batch runs 20
                // heavy reads on a single slot and the cap of N requests becomes
                // N x 20 reads. Entries of one request run back to back instead,
                // in call order; a failed entry settles its own promise and never
                // blocks the next.
                const run = slot.tail.then(() => fn.call(methods, params, raw));
                slot.tail = run.then(() => {}, () => {});
                return trackWork(req, run, SLOT);
            }
            : fn;
    }
    return tracked;
}

/**
 * Build the gate middleware.
 *
 * @param {object}   options
 * @param {number}   options.limit       Max concurrent in-flight requests; <= 0 disables.
 * @param {number}   [options.retryAfter=1] Retry-After header value, seconds.
 * @param {function} [options.skip]      (req) => true to exempt a request from the cap.
 * @param {object|function} [options.body] 429 JSON body, or (req) => body.
 * @returns {function} Express middleware, with .getStats(), .limit, .hold(), .track() and .trackMethods() attached.
 */
function createConcurrencyGate(options){
    options = options || {};

    const limit      = options.limit > 0 ? Math.floor(options.limit) : 0;
    const retryAfter = Number.isFinite(options.retryAfter) ? options.retryAfter : 1;
    const skip       = typeof options.skip === 'function' ? options.skip : () => false;
    const body       = options.body || { error: 'Server busy, retry shortly', code: 'SERVER_BUSY' };

    const state = { inFlight: 0, shed: 0 };

    // Per-gate slot key. The probe reserve and the main cap are both mounted on
    // one app, so a module-level key would let either gate claim the other's slot.
    const SLOT = Symbol('concurrencyGateSlot');

    const middleware = createGateMiddleware(limit, retryAfter, skip, body, state, SLOT);

    middleware.hold = (handler) => createHold(handler, SLOT);
    middleware.track = (req, promise) => trackWork(req, promise, SLOT);
    middleware.trackMethods = (methods) => trackMethodTable(methods, SLOT);

    middleware.limit    = limit;
    // Operational surface: a climbing `shed` is the signal that a stampede is
    // being refused, the same way sync exposes snapshots_rejected.
    middleware.getStats = () => ({ limit, in_flight: state.inFlight, shed: state.shed });

    return middleware;
}

function bodyReservationBytes(req, maxBodyBytes){
    const rawLength = req.headers && req.headers['content-length'];
    if(rawLength !== undefined){
        const text = String(rawLength).trim();
        if(!/^(0|[1-9][0-9]*)$/.test(text)) return maxBodyBytes;
        const declared = Number(text);
        if(!Number.isSafeInteger(declared)) return maxBodyBytes;
        return declared === 0 ? 0 : maxBodyBytes;
    }
    return req.headers && req.headers['transfer-encoding'] ? maxBodyBytes : 0;
}

function releaseBodyReservation(req){
    const reservation = req && req[BODY_RESERVATION];
    if(reservation) reservation.release();
}

/**
 * Bound bytes held by body parsers before request concurrency gates.
 *
 * Every non-empty body reserves the parser's full per-body limit. Reserving
 * only a small declared length would admit enough stalled sockets for their
 * fixed overhead to dominate RSS, and would undercount compressed bodies. A
 * chunked body makes the same reservation because its size is unknown. Excess
 * uploads are refused and their connections closed.
 *
 * @param {object} options
 * @param {number} options.limit Process-wide bytes available to body parsers.
 * @param {number} options.maxBodyBytes Maximum bytes one parser can retain.
 * @returns {function} Express middleware with .getStats() and .limit attached.
 */
function createBodyByteGate(options){
    options = options || {};
    const limit = options.limit > 0 ? Math.floor(options.limit) : 0;
    const maxBodyBytes = options.maxBodyBytes > 0 ? Math.floor(options.maxBodyBytes) : 0;
    const retryAfter = Number.isFinite(options.retryAfter) ? options.retryAfter : 1;
    const body = options.body || { error: 'Server busy, retry shortly', code: 'SERVER_BUSY' };
    const state = { inFlightBytes: 0, shed: 0 };

    const middleware = function bodyByteGate(req, res, next){
        if(limit <= 0 || maxBodyBytes <= 0) return next();
        const bytes = bodyReservationBytes(req, maxBodyBytes);
        if(bytes <= 0) return next();

        if(bytes > limit - state.inFlightBytes){
            state.shed++;
            res.setHeader('Retry-After', String(retryAfter));
            res.setHeader('Connection', 'close');
            res.once('finish', () => req.destroy());
            res.status(429).json(typeof body === 'function' ? body(req) : body);
            return;
        }

        state.inFlightBytes += bytes;
        let released = false;
        const release = () => {
            if(released) return;
            released = true;
            state.inFlightBytes -= bytes;
        };
        req[BODY_RESERVATION] = { release };
        req.once('aborted', release);
        res.once('close', release);
        next();
    };

    middleware.limit = limit;
    middleware.getStats = () => ({
        limit,
        in_flight_bytes: state.inFlightBytes,
        shed: state.shed
    });
    return middleware;
}

/**
 * Split a body parser around the gates: read the body ahead of them, raise its error behind them.
 *
 * A gate counts a request from its headers until its response, and Node keeps
 * a slow upload open for its full requestTimeout (300 s by default). A body
 * parsed behind the gates therefore holds a slot for the whole upload, and one
 * client dripping bytes on a few sockets fills the cap (or the probe reserve)
 * and sheds every other caller. Mount `parse` before the gates so an upload
 * holds only its own socket.
 *
 * A parse failure (bad JSON, oversize body) is parked on the request instead of
 * skipping the gates, and `raise`, mounted right after them, passes it on, so
 * such a request is still counted and shed like any other before it is answered.
 *
 * @param {function} parser Body-parser middleware, such as express.json().
 * @returns {{parse: function, raise: function}} The two halves, mounted around the gates.
 */
function splitBodyParser(parser){
    const PARSE_ERROR = Symbol('bodyParseError');
    return {
        parse: (req, res, next) => parser(req, res, (err) => {
            releaseBodyReservation(req);
            if(err) req[PARSE_ERROR] = err;
            next();
        }),
        raise: (req, res, next) => next(req[PARSE_ERROR])
    };
}

module.exports = { createConcurrencyGate, createBodyByteGate, resolveLimit, splitBodyParser };
