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
//
// A request whose JSON body is still uploading must not hold a concurrency
// slot. Node keeps a slow upload open for its full requestTimeout (300 s by
// default), so if the gates admit a request at its headers and the body is
// read behind them, a single client dripping a few bytes on a handful of
// sockets fills the main cap or the /status probe reserve and every other
// caller, the tracker's own healthcheck included, gets 429 SERVER_BUSY.

const { expect } = require('chai');
const sinon = require('sinon');
const net = require('net');
const http = require('http');
const { createTestApp, createMockTracker } = require('./support/test_app');

const MAIN_CAP = 3;
const PROBE_CAP = 2;
const STALLED_BODY_BYTES = 1000;
const PARSER_BODY_LIMIT_BYTES = 100 * 1024;
const BODY_BYTE_BUDGET = 8 * PARSER_BODY_LIMIT_BYTES;

// Headers plus the first byte of a 1000-byte JSON body, then nothing more.
function openStalled(port, requestLine, forwardedIp) {
    return new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => {
            const forwarded = forwardedIp ? 'X-Forwarded-For: ' + forwardedIp + '\r\n' : '';
            socket.write(requestLine + '\r\nHost: t\r\nContent-Type: application/json\r\n' +
                forwarded + 'Content-Length: ' + STALLED_BODY_BYTES + '\r\n\r\n{');
            socket.reply = '';
            socket.on('data', (chunk) => { socket.reply += chunk.toString('utf8'); });
            resolve(socket);
        });
        socket.on('error', () => {});
        socket.once('error', reject);
    });
}

async function untilRequestsSeen(ctx, target) {
    if (ctx.requestsSeen < target) {
        await new Promise((resolve) => ctx.requestWaiters.push({ target, resolve }));
    }
    await new Promise((resolve) => setImmediate(resolve));
}

function waitForReplyHeaders(socket, getReply) {
    return new Promise((resolve) => {
        const finish = () => {
            if (!getReply().includes('\r\n\r\n')) return;
            socket.off('data', finish);
            resolve();
        };
        socket.on('data', finish);
        finish();
    });
}

function request(port, method, path, body) {
    return new Promise((resolve, reject) => {
        const headers = body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {};
        const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { text += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(text); } catch { /* non-JSON body */ }
                resolve({ status: res.statusCode, body: json });
            });
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

async function startServer(extraConfig = {}) {
    const tracker = createMockTracker(sinon);
    tracker.getUtxosAddress.resolves([]);
    const app = createTestApp(tracker, '', {
        UTXO_TRACKER_MAX_CONCURRENT_REQUESTS: MAIN_CAP,
        UTXO_TRACKER_MAX_CONCURRENT_PROBES: PROBE_CAP,
        UTXO_TRACKER_MAX_IN_FLIGHT_BODY_BYTES: BODY_BYTE_BUDGET,
        UTXO_TRACKER_MAX_BODY_BYTES_PER_SOURCE: 0,
        ...extraConfig
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const ctx = { server, port: server.address().port, sockets: [], requestsSeen: 0, requestWaiters: [] };
    server.on('request', () => {
        ctx.requestsSeen++;
        const ready = ctx.requestWaiters.filter(({ target }) => target <= ctx.requestsSeen);
        ctx.requestWaiters = ctx.requestWaiters.filter(({ target }) => target > ctx.requestsSeen);
        for (const waiter of ready) waiter.resolve();
    });
    return ctx;
}

async function stopServer({ server, sockets }) {
    for (const s of sockets) s.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
}

async function mainCapStaysFree(ctx) {
    const { port } = ctx;
    for (let i = 0; i < MAIN_CAP + 2; i++) ctx.sockets.push(await openStalled(port, 'POST / HTTP/1.1'));
    await untilRequestsSeen(ctx, MAIN_CAP + 2);

    const utxos = await request(port, 'GET', '/utxos/addr');
    expect(utxos.status, 'REST read shed behind stalled uploads').to.equal(200);

    const rpc = await request(port, 'POST', '/',
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getbootstrap', params: [] }));
    // 401 means the call was admitted and reached the admin guard; 429 would mean shed.
    expect(rpc.status, 'JSON-RPC call shed behind stalled uploads').to.equal(401);

    const status = await request(port, 'GET', '/status');
    expect(status.status).to.not.equal(429);
    expect(status.body.request_gate.in_flight, 'stalled uploads counted as in flight').to.equal(0);
    expect(status.body.request_gate.shed).to.equal(0);
}

async function probeReserveStaysFree(ctx) {
    const { port } = ctx;
    for (let i = 0; i < PROBE_CAP + 2; i++) ctx.sockets.push(await openStalled(port, 'GET /status HTTP/1.1'));
    await untilRequestsSeen(ctx, PROBE_CAP + 2);

    const status = await request(port, 'GET', '/status');
    expect(status.status, 'healthcheck shed behind stalled uploads').to.not.equal(429);
    // Only the probe reading these stats holds a reserve slot.
    expect(status.body.probe_gate.in_flight).to.equal(1);
    expect(status.body.probe_gate.shed).to.equal(0);
}

// A body that stalls and then completes is still parsed and routed.
async function completedBodyIsServed(ctx) {
    const socket = await openStalled(ctx.port, 'POST / HTTP/1.1');
    ctx.sockets.push(socket);
    await untilRequestsSeen(ctx, 1);
    // Finish the 1000-byte body: '{' plus padding plus '}' is a JSON object.
    socket.write(' '.repeat(STALLED_BODY_BYTES - 2) + '}');
    await waitForReplyHeaders(socket, () => socket.reply);
    const statusLine = socket.reply.split('\r\n')[0];
    expect(statusLine).to.match(/^HTTP\/1\.1 \d{3}/);
    expect(statusLine).to.not.match(/ (400|413|429) /);
}

async function bodyBytesStayBounded(ctx) {
    const { port } = ctx;
    for (let i = 0; i < BODY_BYTE_BUDGET / PARSER_BODY_LIMIT_BYTES; i++) {
        ctx.sockets.push(await openStalled(port, 'POST / HTTP/1.1'));
    }
    await untilRequestsSeen(ctx, BODY_BYTE_BUDGET / PARSER_BODY_LIMIT_BYTES);

    const refused = [];
    for (let i = 0; i < 16; i++) {
        const socket = await openStalled(port, 'POST / HTTP/1.1');
        ctx.sockets.push(socket);
        refused.push(socket);
    }
    await untilRequestsSeen(ctx, BODY_BYTE_BUDGET / PARSER_BODY_LIMIT_BYTES + refused.length);
    await Promise.all(refused.map((socket) => waitForReplyHeaders(socket, () => socket.reply)));
    for (const socket of refused) {
        expect(socket.reply.split('\r\n')[0], 'upload admitted above body byte budget').to.match(/ 429 /);
        expect(socket.reply).to.include('Connection: close');
    }

    ctx.sockets[0].destroy();
    await new Promise((resolve) => setImmediate(resolve));
    const rpc = await request(port, 'POST', '/',
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getbootstrap', params: [] }));
    expect(rpc.status, 'body byte reservation was not released after abort').to.equal(401);
}

async function bodyReadDeadlineStopsParser(ctx) {
    const socket = await openStalled(ctx.port, 'POST / HTTP/1.1');
    ctx.sockets.push(socket);
    await untilRequestsSeen(ctx, 1);
    await waitForReplyHeaders(socket, () => socket.reply);
    expect(socket.reply.split('\r\n')[0]).to.match(/ 408 /);
    await new Promise((resolve) => setImmediate(resolve));
    const rpc = await request(ctx.port, 'POST', '/',
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getbootstrap', params: [] }));
    expect(rpc.status, 'timed-out parser kept its body reservation').to.equal(401);
}

async function sourceCapKeepsAnotherCallerAvailable(ctx) {
    const first = await openStalled(ctx.port, 'POST / HTTP/1.1', '203.0.113.1');
    const second = await openStalled(ctx.port, 'POST / HTTP/1.1', '203.0.113.1');
    const excess = await openStalled(ctx.port, 'POST / HTTP/1.1', '203.0.113.1');
    ctx.sockets.push(first, second, excess);
    await untilRequestsSeen(ctx, 3);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(excess.reply.split('\r\n')[0]).to.match(/ 429 /);

    const other = await openStalled(ctx.port, 'POST / HTTP/1.1', '203.0.113.2');
    ctx.sockets.push(other);
    await untilRequestsSeen(ctx, 4);
    other.write(' '.repeat(STALLED_BODY_BYTES - 2) + '}');
    await waitForReplyHeaders(other, () => other.reply);
    expect(other.reply.split('\r\n')[0]).to.not.match(/ 429 /);
}

async function trustedReserveSurvivesPublicFill(ctx) {
    for (let index = 1; index <= 7; index++) {
        ctx.sockets.push(await openStalled(ctx.port, 'POST / HTTP/1.1', '203.0.113.' + index));
    }
    const publicExcess = await openStalled(ctx.port, 'POST / HTTP/1.1', '203.0.113.8');
    ctx.sockets.push(publicExcess);
    await untilRequestsSeen(ctx, 8);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(publicExcess.reply.split('\r\n')[0]).to.match(/ 429 /);

    const trusted = await openStalled(ctx.port, 'POST / HTTP/1.1', '198.51.100.7');
    ctx.sockets.push(trusted);
    await untilRequestsSeen(ctx, 9);
    trusted.write(' '.repeat(STALLED_BODY_BYTES - 2) + '}');
    await waitForReplyHeaders(trusted, () => trusted.reply);
    expect(trusted.reply.split('\r\n')[0]).to.not.match(/ 429 /);
}

describe('stalled JSON body uploads hold no concurrency slot', function () {
    this.timeout(20000);
    let ctx;
    beforeEach(async function () { ctx = await startServer(); });
    afterEach(async function () { await stopServer(ctx); });

    it('leaves the main cap free for other callers while POST bodies stall', () => mainCapStaysFree(ctx));
    it('leaves the /status probe reserve free while GET /status bodies stall', () => probeReserveStaysFree(ctx));
    it('still answers a stalled body once it completes', () => completedBodyIsServed(ctx));
    it('refuses uploads above the process-wide in-flight body byte budget', () => bodyBytesStayBounded(ctx));
    it('stops a body parser at the read deadline before releasing its reservation', async function () {
        await stopServer(ctx);
        ctx = await startServer({ UTXO_TRACKER_BODY_READ_TIMEOUT_MS: 50 });
        await bodyReadDeadlineStopsParser(ctx);
    });
    it('keeps another source available when one source fills its share', async function () {
        await stopServer(ctx);
        ctx = await startServer({
            UTXO_TRACKER_TRUST_PROXY_HOPS: '1',
            UTXO_TRACKER_MAX_BODY_BYTES_PER_SOURCE: 2 * PARSER_BODY_LIMIT_BYTES
        });
        await sourceCapKeepsAnotherCallerAvailable(ctx);
    });
    it('keeps the trusted reserve available after the public body pool fills', async function () {
        await stopServer(ctx);
        ctx = await startServer({
            UTXO_TRACKER_TRUST_PROXY_HOPS: '1',
            UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS: '198.51.100.7',
            UTXO_TRACKER_TRUSTED_BODY_BYTES_RESERVE: PARSER_BODY_LIMIT_BYTES
        });
        await trustedReserveSurvivesPublicFill(ctx);
    });
});
