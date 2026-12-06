'use strict';

// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const sinon = require('sinon');
const { createBodyByteGate } = require('../../src/server/concurrency_gate');

function fakeRequest(ip) {
    const req = new EventEmitter();
    req.ip = ip;
    req.headers = { 'content-length': '1' };
    req.destroy = sinon.spy();
    return req;
}

function fakeResponse() {
    const res = new EventEmitter();
    res.headers = {};
    res.setHeader = (name, value) => { res.headers[name] = value; };
    res.status = (status) => { res.statusCode = status; return res; };
    res.json = (body) => {
        res.body = body;
        queueMicrotask(() => res.emit('finish'));
        return res;
    };
    return res;
}

function enter(gate, ip) {
    const req = fakeRequest(ip);
    const res = fakeResponse();
    const next = sinon.spy();
    gate(req, res, next);
    return { req, res, next };
}

function abortAll(entries) {
    for (const entry of entries) entry.req.emit('aborted');
}

function defineSourceLimitTests() {
    it('caps one source without refusing a second source', function () {
        const gate = createBodyByteGate({
            limit: 400, maxBodyBytes: 100, maxBytesPerSource: 200
        });
        const first = enter(gate, '203.0.113.1');
        const second = enter(gate, '203.0.113.1');
        const excess = enter(gate, '203.0.113.1');
        const other = enter(gate, '203.0.113.2');
        expect(first.next.calledOnce).to.equal(true);
        expect(second.next.calledOnce).to.equal(true);
        expect(excess.res.statusCode).to.equal(429);
        expect(other.next.calledOnce).to.equal(true);
        abortAll([first, second, other]);
        expect(gate.getStats().in_flight_bytes).to.equal(0);
        expect(gate.getStats().source_count).to.equal(0);
    });

    it('treats IPv4 and its mapped IPv6 form as one source', function () {
        const gate = createBodyByteGate({
            limit: 300, maxBodyBytes: 100, maxBytesPerSource: 100
        });
        const first = enter(gate, '203.0.113.4');
        const mapped = enter(gate, '::ffff:203.0.113.4');
        expect(first.next.calledOnce).to.equal(true);
        expect(mapped.res.statusCode).to.equal(429);
        abortAll([first]);
    });
}

function defineReservationTests() {
    it('keeps a trusted reserve available after the public pool fills', function () {
        const gate = createBodyByteGate({
            limit: 400,
            maxBodyBytes: 100,
            trustedReserveBytes: 100,
            isTrusted: (req) => req.ip === '198.51.100.7'
        });
        const publicEntries = [
            enter(gate, '203.0.113.1'),
            enter(gate, '203.0.113.2'),
            enter(gate, '203.0.113.3')
        ];
        const publicExcess = enter(gate, '203.0.113.4');
        const trusted = enter(gate, '198.51.100.7');
        expect(publicExcess.res.statusCode).to.equal(429);
        expect(trusted.next.calledOnce).to.equal(true);
        abortAll([...publicEntries, trusted]);
        expect(gate.getStats().in_flight_bytes).to.equal(0);
    });

    it('times out a stalled reservation and admits the next body', async function () {
        const gate = createBodyByteGate({
            limit: 100, maxBodyBytes: 100, readTimeoutMs: 20
        });
        const stalled = enter(gate, '203.0.113.1');
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(stalled.res.statusCode).to.equal(408);
        expect(stalled.res.body.code).to.equal('BODY_TIMEOUT');
        expect(gate.getStats().timed_out).to.equal(1);
        expect(gate.getStats().in_flight_bytes).to.equal(0);
        const next = enter(gate, '203.0.113.2');
        expect(next.next.calledOnce).to.equal(true);
        abortAll([next]);
    });
}

describe('body byte gate client isolation', function () {
    defineSourceLimitTests();
    defineReservationTests();
});
