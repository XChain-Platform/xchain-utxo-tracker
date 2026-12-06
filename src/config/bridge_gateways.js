/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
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

const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');

function normalizeIp(ip) {
    if (typeof ip !== 'string') return '';
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) return mapped[1];
    const ipv6 = ipv6ToBigInt(ip);
    return ipv6 === null ? ip : bigIntToIpv6(ipv6);
}

function ipv4ToInt(address) {
    if (net.isIP(address) !== 4) return null;
    return address.split('.').reduce((value, octet) => ((value * 256) + Number(octet)) >>> 0, 0);
}

function intToIpv4(value) {
    return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');
}

function firstHost(cidr) {
    const [address, rawPrefix, extra] = String(cidr || '').split('/');
    const prefix = /^\d+$/.test(rawPrefix || '') ? Number(rawPrefix) : NaN;
    const value = ipv4ToInt(address);
    if (value === null || extra !== undefined || prefix < 1 || prefix > 30) return null;
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    return intToIpv4(((value & mask) + 1) >>> 0);
}

function ipv6ToBigInt(address) {
    if (typeof address !== 'string' || net.isIP(address) !== 6) return null;
    const halves = address.toLowerCase().split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
    const groups = [...left, ...new Array(missing).fill('0'), ...right];
    if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
    return groups.reduce((value, group) => (value << 16n) | BigInt('0x' + group), 0n);
}

function bigIntToIpv6(value) {
    const groups = [];
    for (let shift = 112n; shift >= 0n; shift -= 16n) {
        groups.push(((value >> shift) & 0xffffn).toString(16));
    }
    return groups.join(':');
}

function firstIpv6Host(cidr) {
    const [address, rawPrefix, extra] = String(cidr || '').split('/');
    const prefix = /^\d+$/.test(rawPrefix || '') ? Number(rawPrefix) : NaN;
    const value = ipv6ToBigInt(address);
    if (value === null || extra !== undefined || prefix < 1 || prefix > 126) return null;
    if ((value >> 118n) === 0x3fan) return null;
    const hostBits = 128n - BigInt(prefix);
    return bigIntToIpv6(((value >> hostBits) << hostBits) + 1n);
}

function routeGateway(raw) {
    if (!/^[0-9a-f]{8}$/i.test(raw || '') || /^0{8}$/.test(raw)) return null;
    const octets = raw.match(/../g).reverse().map((hex) => Number.parseInt(hex, 16));
    return octets.every(Number.isInteger) ? octets.join('.') : null;
}

function routeGateways(text) {
    const gateways = [];
    for (const line of String(text || '').split(/\r?\n/)) {
        const fields = line.trim().split(/\s+/);
        if (fields.length >= 3 && fields[1] === '00000000') {
            const gateway = routeGateway(fields[2]);
            if (gateway) gateways.push(gateway);
        }
    }
    return gateways;
}

function ipv6RouteGateways(text) {
    const gateways = [];
    for (const line of String(text || '').split(/\r?\n/)) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 5 || !/^0{32}$/.test(fields[0]) || fields[1] !== '00') continue;
        if (!/^[0-9a-f]{32}$/i.test(fields[4]) || /^0{32}$/.test(fields[4])) continue;
        gateways.push(fields[4].match(/.{4}/g).map((group) => group.replace(/^0+(?=.)/, '')).join(':'));
    }
    return gateways.map(normalizeIp);
}

function discoverGatewayAddresses({ interfaces = {}, ipv4RouteText = '', ipv6RouteText = '' } = {}) {
    const gateways = new Set([...routeGateways(ipv4RouteText), ...ipv6RouteGateways(ipv6RouteText)]);
    for (const entries of Object.values(interfaces || {})) {
        for (const entry of entries || []) {
            if (entry.internal) continue;
            const gateway = entry.family === 'IPv4' || entry.family === 4
                ? firstHost(entry.cidr) : firstIpv6Host(entry.cidr);
            if (gateway) gateways.add(gateway);
        }
    }
    return [...gateways];
}

function discoverBridgeGateways(options = {}) {
    let interfaces = options.interfaces;
    if (interfaces === undefined) {
        try { interfaces = os.networkInterfaces(); }
        catch { interfaces = {}; }
    }
    let ipv4RouteText = options.ipv4RouteText;
    let ipv6RouteText = options.ipv6RouteText;
    if (ipv4RouteText === undefined) {
        try { ipv4RouteText = fs.readFileSync('/proc/net/route', 'utf8'); }
        catch { ipv4RouteText = ''; }
    }
    if (ipv6RouteText === undefined) {
        try { ipv6RouteText = fs.readFileSync('/proc/net/ipv6_route', 'utf8'); }
        catch { ipv6RouteText = ''; }
    }
    return discoverGatewayAddresses({ interfaces, ipv4RouteText, ipv6RouteText });
}

module.exports = { discoverBridgeGateways, discoverGatewayAddresses, normalizeIp };
