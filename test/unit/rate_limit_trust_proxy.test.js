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
// The per-IP rate limiter keys on req.ip, and Express derives req.ip from
// X-Forwarded-For only as far as `trust proxy` allows. The tracker port is
// normally published directly, so trusting any hop by default lets a caller
// write its own limiter key and rotate past the limit one header per request.
// These tests drive the real base middleware: with no hop count configured a
// rotating X-Forwarded-For must still share one bucket, and with a declared
// hop the per-client buckets of the behind-a-proxy mode must still work.

const { expect } = require('chai');
const express = require('express');
const supertest = require('supertest');

const { installBaseMiddleware, resolveTrustProxyHops, resolveTrustedPeers, resolveServicePeerConfig } = require('../../src/api/startup');
const serviceConfig = require('../../src/config');

const LIMIT = 3;
const RAIL_REPLAY_SECONDS = 5 * 60;

function buildApp(extraConfig, useStartupDefaults = false) {
    const app = express();
    let config = {
        installUnmatchedRouteLabel: () => {},
        CORS_ORIGIN: undefined,
        UTXO_TRACKER_RATE_LIMIT_RPM: String(LIMIT),
        ...extraConfig
    };
    if (useStartupDefaults) config = resolveServicePeerConfig(config);
    installBaseMiddleware(app, config);
    app.get('/status', (req, res) => res.json({ ok: true }));
    return app;
}

// Sends `count` sequential GET /status requests, each with a distinct forged
// X-Forwarded-For, and returns the responses in order.
async function sendRotating(app, count) {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
        const agent = supertest(server);
        const responses = [];
        for (let j = 0; j < count; j++) {
            responses.push(await agent.get('/status').set('X-Forwarded-For', '10.88.' + (j >> 8) + '.' + (j & 255)));
        }
        return responses;
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

async function sendFromLoopback(app, paths) {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
        const agent = supertest(server);
        const responses = [];
        for (const path of paths) responses.push(await agent.get(path));
        return responses;
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

async function withUnsetTrustedPeers(run) {
    const previous = process.env.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS;
    delete process.env.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS;
    try {
        return await run();
    } finally {
        if (previous === undefined) delete process.env.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS;
        else process.env.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS = previous;
    }
}

async function replayTwoClients(app) {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const originalNow = Date.now;
    const startedAt = originalNow();
    try {
        const pollingClient = supertest.agent(server);
        const buildingClient = supertest.agent(server);
        const pollStatuses = [];
        const builds = [];
        for (let second = 0; second <= RAIL_REPLAY_SECONDS; second++) {
            Date.now = () => startedAt + second * 1000;
            for (const path of ['/status', '/tx/' + second, '/status']) {
                pollStatuses.push((await pollingClient.get(path)).status);
            }
            if (second % 5 === 0) builds.push(await buildingClient.get('/utxos/build-' + second));
        }
        return { pollStatuses, builds };
    } finally {
        Date.now = originalNow;
        await new Promise((resolve) => server.close(resolve));
    }
}

describe('tracker per-IP rate limiter and X-Forwarded-For', function () {
    it('a forged X-Forwarded-For does not grant a fresh bucket when no hop count is set', async function () {
        const responses = await sendRotating(buildApp({ UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS: '' }), LIMIT + 2);
        const statuses = responses.map((r) => r.status);
        expect(statuses.slice(0, LIMIT)).to.deep.equal([200, 200, 200]);
        expect(statuses.slice(LIMIT), 'rotating X-Forwarded-For walked past the per-IP limit').to.deep.equal([429, 429]);
        for (const r of responses.slice(LIMIT)) expect(r.body.code).to.equal('RATE_LIMITED');
    });

    it('a declared hop count still gives each forwarded client its own bucket', async function () {
        const responses = await sendRotating(buildApp({
            UTXO_TRACKER_TRUST_PROXY_HOPS: '1',
            UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS: ''
        }), LIMIT + 2);
        expect(responses.map((r) => r.status)).to.deep.equal([200, 200, 200, 200, 200]);
    });

    it('resolves the hop count to 0 by default and refuses values that would trust client entries', function () {
        expect(resolveTrustProxyHops(undefined)).to.equal(0);
        expect(resolveTrustProxyHops('')).to.equal(0);
        expect(resolveTrustProxyHops('0')).to.equal(0);
        expect(resolveTrustProxyHops('2')).to.equal(2);
        expect(resolveTrustProxyHops('80')).to.equal(0);
        expect(resolveTrustProxyHops('true')).to.equal(0);
        expect(resolveTrustProxyHops('-1')).to.equal(0);
    });
});

describe('tracker per-IP rate limiter trusted peers', function () {
    it('keeps every build available in a five-minute two-client rail replay with no setting injected', async function () {
        await withUnsetTrustedPeers(async () => {
            const app = buildApp({}, true);
            app.get('/tx/:txid', (req, res) => res.json({ block: null }));
            app.get('/utxos/:address', (req, res) => res.json({ utxos: [] }));
            const { pollStatuses, builds } = await replayTwoClients(app);
            expect(serviceConfig.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS).to.include('127.0.0.0/8');
            expect(resolveTrustedPeers(serviceConfig.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS)('172.19.8.4')).to.equal(true);
            expect(resolveTrustedPeers(serviceConfig.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS)('192.168.1.2')).to.equal(false);
            expect(pollStatuses).to.have.length((RAIL_REPLAY_SECONDS + 1) * 3);
            expect(pollStatuses.every((status) => status === 200)).to.equal(true);
            expect(builds).to.have.length(RAIL_REPLAY_SECONDS / 5 + 1);
            expect(builds.every((response) => response.status === 200)).to.equal(true);
            expect(builds.every((response) => Array.isArray(response.body.utxos))).to.equal(true);
        });
    });

    it('still refuses an untrusted caller after the configured budget', async function () {
        const responses = await sendFromLoopback(
            buildApp({ UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS: '10.0.0.9' }),
            new Array(LIMIT + 2).fill('/status')
        );
        expect(responses.slice(0, LIMIT).map((r) => r.status)).to.deep.equal(new Array(LIMIT).fill(200));
        expect(responses.slice(LIMIT).map((r) => r.status)).to.deep.equal([429, 429]);
    });

    it('allows an explicit empty centralized setting to disable the default', async function () {
        const previous = process.env.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS;
        process.env.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS = '';
        try {
            const responses = await sendFromLoopback(buildApp({}, true), new Array(LIMIT + 2).fill('/status'));
            expect(responses.map((r) => r.status)).to.deep.equal([200, 200, 200, 429, 429]);
        } finally {
            if (previous === undefined) delete process.env.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS;
            else process.env.UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS = previous;
        }
    });

    it('does not trust a forged forwarded address when no proxy hop is trusted', async function () {
        const app = buildApp({ UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS: '10.88.0.0/16' });
        const responses = await sendRotating(app, LIMIT + 1);
        expect(responses[LIMIT].status).to.equal(429);
    });

    it('matches exact addresses and CIDRs while invalid entries fail closed', function () {
        expect(resolveTrustedPeers(undefined)).to.equal(null);
        expect(resolveTrustedPeers('')).to.equal(null);
        expect(resolveTrustedPeers('not-an-ip, 0.0.0.0/0, ::/0')).to.equal(null);
        const isTrusted = resolveTrustedPeers('junk, 172.19.0.0/16, ::1');
        expect(isTrusted('172.19.8.4')).to.equal(true);
        expect(isTrusted('::ffff:172.19.8.4')).to.equal(true);
        expect(isTrusted('172.20.8.4')).to.equal(false);
        expect(isTrusted('::1')).to.equal(true);
        expect(isTrusted(undefined)).to.equal(false);
    });
});
