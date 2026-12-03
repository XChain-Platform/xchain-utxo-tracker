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
const { discoverGatewayAddresses, normalizeIp } = require('../../src/config/bridge_gateways');

describe('bridge gateway discovery', function () {
    it('finds the first host of each non-internal IPv4 interface subnet', function () {
        const gateways = discoverGatewayAddresses({
            interfaces: {
                eth0: [{ family: 'IPv4', internal: false, cidr: '172.18.4.9/16' }],
                lo: [{ family: 'IPv4', internal: true, cidr: '127.0.0.1/8' }]
            }
        });
        expect(gateways).to.deep.equal(['172.18.0.1']);
    });

    it('decodes the Linux default route gateway from little-endian hex', function () {
        const route = 'Iface Destination Gateway Flags RefCnt Use Metric Mask\n' +
            'eth0 00000000 010012AC 0003 0 0 0 00000000\n';
        const gateways = discoverGatewayAddresses({ interfaces: {}, ipv4RouteText: route });
        expect(gateways).to.deep.equal(['172.18.0.1']);
    });

    it('normalizes IPv4-mapped addresses before policy comparisons', function () {
        expect(normalizeIp('::ffff:172.18.0.1')).to.equal('172.18.0.1');
        expect(normalizeIp('172.18.0.1')).to.equal('172.18.0.1');
        expect(normalizeIp(undefined)).to.equal('');
    });
});
