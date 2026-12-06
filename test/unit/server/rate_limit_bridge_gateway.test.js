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

const { expect } = require('chai');
const express = require('express');
const os = require('node:os');
const supertest = require('supertest');
const sinon = require('sinon');
const { installBaseMiddleware } = require('../../../src/api/startup');
const { discoverBridgeGateways, discoverGatewayAddresses, normalizeIp } = require('../../../src/config/bridge_gateways');

const LIMIT = 3;
const DEFAULT_TRUST = '127.0.0.0/8,::1,172.16.0.0/12';

function buildApp(extraConfig) {
    const app = express();
    installBaseMiddleware(app, {
        installUnmatchedRouteLabel: () => {},
        CORS_ORIGIN: undefined,
        UTXO_TRACKER_RATE_LIMIT_RPM: String(LIMIT),
        UTXO_TRACKER_TRUST_PROXY_HOPS: '1',
        ...extraConfig
    });
    app.get('/status', (req, res) => res.json({ ok: true }));
    return app;
}

async function sendForwarded(app, ip, count = LIMIT + 2) {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
        const agent = supertest(server);
        const responses = [];
        for (let index = 0; index < count; index++) {
            responses.push(await agent.get('/status').set('X-Forwarded-For', ip));
        }
        return responses;
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

function statuses(responses) {
    return responses.map((response) => response.status);
}

describe('bridge gateway rate-limit policy', function () {
    it('limits a discovered gateway while exempting a sibling container', async function () {
        const config = {
            UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS: DEFAULT_TRUST,
            UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS_DEFAULTED: true,
            UTXO_TRACKER_BRIDGE_GATEWAYS: ['172.18.0.1']
        };
        const gateway = await sendForwarded(buildApp(config), '172.18.0.1');
        expect(statuses(gateway)).to.deep.equal([200, 200, 200, 429, 429]);
        expect(gateway.slice(LIMIT).every((response) => response.body.code === 'RATE_LIMITED')).to.equal(true);
        const sibling = await sendForwarded(buildApp(config), '172.18.0.3');
        expect(statuses(sibling)).to.deep.equal([200, 200, 200, 200, 200]);
    });

    it('normalizes an IPv4-mapped gateway before applying the deny', async function () {
        const app = buildApp({
            UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS: DEFAULT_TRUST,
            UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS_DEFAULTED: true,
            UTXO_TRACKER_BRIDGE_GATEWAYS: ['172.18.0.1']
        });
        expect(statuses(await sendForwarded(app, '::ffff:172.18.0.1')))
            .to.deep.equal([200, 200, 200, 429, 429]);
    });

    it('fails closed to loopback trust when default discovery is empty', async function () {
        const config = {
            UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS: DEFAULT_TRUST,
            UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS_DEFAULTED: true,
            UTXO_TRACKER_BRIDGE_GATEWAYS: []
        };
        expect(statuses(await sendForwarded(buildApp(config), '172.18.0.3')))
            .to.deep.equal([200, 200, 200, 429, 429]);
        expect(statuses(await sendForwarded(buildApp(config), '127.0.0.1')))
            .to.deep.equal([200, 200, 200, 200, 200]);
    });
});

describe('bridge gateway operator overrides', function () {
    it('honors an exact gateway entry but not a covering IPv4 CIDR', async function () {
        const base = {
            UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS_DEFAULTED: false,
            UTXO_TRACKER_BRIDGE_GATEWAYS: ['172.18.0.1']
        };
        const exact = buildApp({ ...base, UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS: '172.18.0.1' });
        expect(statuses(await sendForwarded(exact, '172.18.0.1')))
            .to.deep.equal([200, 200, 200, 200, 200]);
        const cidr = buildApp({ ...base, UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS: '172.18.0.0/16' });
        expect(statuses(await sendForwarded(cidr, '172.18.0.1')))
            .to.deep.equal([200, 200, 200, 429, 429]);
    });

    it('honors an exact gateway entry but not a covering IPv6 CIDR', async function () {
        const gateway = 'fd00::1';
        const base = {
            UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS_DEFAULTED: false,
            UTXO_TRACKER_BRIDGE_GATEWAYS: [gateway]
        };
        const cidr = buildApp({ ...base, UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS: 'fd00::/64' });
        expect(statuses(await sendForwarded(cidr, gateway))).to.deep.equal([200, 200, 200, 429, 429]);
        const exact = buildApp({ ...base, UTXO_TRACKER_RATE_LIMIT_TRUSTED_IPS: gateway });
        expect(statuses(await sendForwarded(exact, gateway))).to.deep.equal([200, 200, 200, 200, 200]);
    });
});

describe('bridge gateway discovery', function () {
    afterEach(function () { sinon.restore(); });

    it('finds first-host gateways for non-internal IPv4 and IPv6 interfaces', function () {
        const gateways = discoverGatewayAddresses({ interfaces: {
            eth0: [{ family: 'IPv4', internal: false, cidr: '172.18.4.9/16' }],
            eth1: [{ family: 'IPv6', internal: false, cidr: 'fd00:1234::9/64' }],
            eth2: [{ family: 'IPv6', internal: false, cidr: 'fe80::9/64' }]
        } });
        expect(gateways).to.deep.equal(['172.18.0.1', 'fd00:1234:0:0:0:0:0:1']);
    });

    it('decodes IPv4 and IPv6 default-route gateways', function () {
        const ipv4RouteText = 'Iface Destination Gateway Flags RefCnt Use Metric Mask\n' +
            'eth0 00000000 010012AC 0003 0 0 0 00000000\n';
        const ipv6RouteText = '00000000000000000000000000000000 00 ' +
            '00000000000000000000000000000000 00 fd000000000000000000000000000001 00000000\n';
        expect(discoverGatewayAddresses({ interfaces: {}, ipv4RouteText, ipv6RouteText }))
            .to.deep.equal(['172.18.0.1', 'fd00:0:0:0:0:0:0:1']);
    });

    it('normalizes mapped and compressed addresses before policy comparisons', function () {
        expect(normalizeIp('::ffff:172.18.0.1')).to.equal('172.18.0.1');
        expect(normalizeIp('fd00::1')).to.equal('fd00:0:0:0:0:0:0:1');
        expect(normalizeIp(undefined)).to.equal('');
    });

    it('fails closed when interface discovery is unavailable', function () {
        sinon.stub(os, 'networkInterfaces').throws(new Error('unavailable'));
        expect(discoverBridgeGateways({ ipv4RouteText: '', ipv6RouteText: '' })).to.deep.equal([]);
    });
});
