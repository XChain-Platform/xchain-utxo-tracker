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
 *********************************************************************/

'use strict';

const BODY_RESERVATION = Symbol('bodyByteReservation');

function bodyReservationBytes(req, maxBodyBytes) {
    const rawLength = req.headers && req.headers['content-length'];
    if (rawLength !== undefined) {
        const text = String(rawLength).trim();
        if (!/^(0|[1-9][0-9]*)$/.test(text)) return maxBodyBytes;
        const declared = Number(text);
        if (!Number.isSafeInteger(declared)) return maxBodyBytes;
        return declared === 0 ? 0 : maxBodyBytes;
    }
    return req.headers && req.headers['transfer-encoding'] ? maxBodyBytes : 0;
}

function sourceKey(req) {
    const raw = String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown');
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(raw);
    return mapped ? mapped[1] : raw;
}

function rejectUpload(req, res, state, retryAfter, body) {
    state.shed++;
    res.setHeader('Retry-After', String(retryAfter));
    res.setHeader('Connection', 'close');
    res.once('finish', () => req.destroy());
    res.status(429).json(typeof body === 'function' ? body(req) : body);
}

function canReserve(state, bytes, trusted, source, settings) {
    if (bytes > settings.limit - state.inFlightBytes) return false;
    if (trusted) return true;
    if (bytes > settings.publicLimit - state.publicInFlightBytes) return false;
    const sourceBytes = state.bySource.get(source) || 0;
    return settings.maxBytesPerSource <= 0 || bytes <= settings.maxBytesPerSource - sourceBytes;
}

function releaseReservation(state, reservation, timer) {
    if (reservation.released) return;
    reservation.released = true;
    if (timer.value) clearTimeout(timer.value);
    state.inFlightBytes -= reservation.bytes;
    if (reservation.trusted) return;
    state.publicInFlightBytes -= reservation.bytes;
    const remaining = (state.bySource.get(reservation.source) || 0) - reservation.bytes;
    if (remaining > 0) state.bySource.set(reservation.source, remaining);
    else state.bySource.delete(reservation.source);
}

function timeOutReservation(req, res, state, reservation) {
    if (reservation.released) return;
    reservation.timedOut = true;
    state.timedOut++;
    if (res.headersSent) {
        req.destroy();
        reservation.release();
        return;
    }
    res.setHeader('Connection', 'close');
    res.once('finish', () => {
        req.destroy();
        reservation.release();
    });
    res.status(408).json({ error: 'Request body not received in time', code: 'BODY_TIMEOUT' });
}

function attachReservation(req, res, state, details, readTimeoutMs) {
    const timer = { value: null };
    const reservation = { ...details, released: false, timedOut: false };
    reservation.release = () => releaseReservation(state, reservation, timer);
    req[BODY_RESERVATION] = reservation;
    req.once('aborted', reservation.release);
    res.once('close', reservation.release);
    if (readTimeoutMs > 0) {
        timer.value = setTimeout(() => timeOutReservation(req, res, state, reservation), readTimeoutMs);
        timer.value.unref();
    }
}

function resolveSettings(options) {
    const limit = options.limit > 0 ? Math.floor(options.limit) : 0;
    const maxBodyBytes = options.maxBodyBytes > 0 ? Math.floor(options.maxBodyBytes) : 0;
    const reserveMax = Math.max(0, limit - maxBodyBytes);
    const trustedReserveBytes = Math.min(
        options.trustedReserveBytes > 0 ? Math.floor(options.trustedReserveBytes) : 0,
        reserveMax
    );
    return {
        limit,
        maxBodyBytes,
        publicLimit: limit - trustedReserveBytes,
        trustedReserveBytes,
        maxBytesPerSource: options.maxBytesPerSource > 0 ? Math.floor(options.maxBytesPerSource) : 0,
        readTimeoutMs: options.readTimeoutMs > 0 ? Math.floor(options.readTimeoutMs) : 0,
        retryAfter: Number.isFinite(options.retryAfter) ? options.retryAfter : 1,
        body: options.body || { error: 'Server busy, retry shortly', code: 'SERVER_BUSY' },
        isTrusted: typeof options.isTrusted === 'function' ? options.isTrusted : () => false
    };
}

/**
 * Bound parser memory, one source's share, and each reservation's lifetime.
 *
 * Every non-empty body reserves the parser's full limit. Public callers share
 * a bounded pool and a per-source cap, while trusted services can use a small
 * reserve. Every release path clears the same idempotent reservation.
 */
function createBodyByteGate(options) {
    const settings = resolveSettings(options || {});
    const state = { inFlightBytes: 0, publicInFlightBytes: 0, bySource: new Map(), shed: 0, timedOut: 0 };
    const middleware = function bodyByteGate(req, res, next) {
        if (settings.limit <= 0 || settings.maxBodyBytes <= 0) return next();
        const bytes = bodyReservationBytes(req, settings.maxBodyBytes);
        if (bytes <= 0) return next();
        const trusted = settings.isTrusted(req);
        const source = sourceKey(req);
        if (!canReserve(state, bytes, trusted, source, settings)) {
            rejectUpload(req, res, state, settings.retryAfter, settings.body);
            return;
        }
        state.inFlightBytes += bytes;
        if (!trusted) {
            state.publicInFlightBytes += bytes;
            state.bySource.set(source, (state.bySource.get(source) || 0) + bytes);
        }
        attachReservation(req, res, state, { bytes, trusted, source }, settings.readTimeoutMs);
        next();
    };
    middleware.limit = settings.limit;
    middleware.getStats = () => ({
        limit: settings.limit,
        in_flight_bytes: state.inFlightBytes,
        public_in_flight_bytes: state.publicInFlightBytes,
        source_count: state.bySource.size,
        max_bytes_per_source: settings.maxBytesPerSource,
        trusted_reserve_bytes: settings.trustedReserveBytes,
        shed: state.shed,
        timed_out: state.timedOut
    });
    return middleware;
}

function releaseBodyReservation(req) {
    const reservation = req && req[BODY_RESERVATION];
    if (!reservation) return false;
    reservation.release();
    return reservation.timedOut;
}

module.exports = { createBodyByteGate, releaseBodyReservation };
