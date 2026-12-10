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

// Boot-time consensus-pin verification, mirroring the decoder, indexer and hub.
// The tracker constructor must call coins.verifyConsensusPin(<net>) fail-closed
// BEFORE it reads the WIRE_FORMAT auxPow decision or opens any DB, so a drifted
// or partially re-vendored coin bundle halts instead of fetching and stripping
// block bytes under divergent network params once a pin is armed.
//
// The standalone bulk seeder (src/bulk_sync/dump.js) is its own process and is
// covered here too: it never constructs a tracker, so the constructor check
// cannot reach it.

const { expect } = require('chai');
const sinon = require('sinon');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const XChainUtxoTracker = require('../../src/XChainUtxoTracker');
const coins = require('../../src/coins');

function makeTracker(networkKey) {
    return new XChainUtxoTracker(networkKey, '127.0.0.1', '8332', 'u', 'p', 'db-consensus-pin-boot', false);
}

function loadCoinsWithTamperedMainnetCoin(tick) {
    const indexPath = require.resolve('../../src/coins');
    const bundled = require(`../../src/coins/${tick}.js`);
    const tampered = JSON.parse(JSON.stringify(bundled));
    tampered.networks.mainnet.firstBlock += 1;

    const originalLoad = Module._load; // eslint-disable-line no-underscore-dangle -- Node's Module._load is the only hook for stubbing require
    delete require.cache[indexPath];
    try {
        Module._load = function (request, parent, isMain) { // eslint-disable-line no-underscore-dangle -- Node's Module._load is the only hook for stubbing require
            if (parent && parent.filename === indexPath && request === `./${tick}.js`) return tampered;
            return originalLoad.call(this, request, parent, isMain);
        };
        return require(indexPath);
    } finally {
        Module._load = originalLoad; // eslint-disable-line no-underscore-dangle -- Node's Module._load is the only hook for stubbing require
        delete require.cache[indexPath];
    }
}

describe('utxo-tracker boot consensus-pin verification', function () {
    afterEach(() => sinon.restore());

    it('derives the consensus network from the "<fullname>-<network>" key', function () {
        expect(makeTracker('dogecoin-mainnet').consensusNetwork).to.equal('mainnet');
        expect(makeTracker('bitcoin-regtest').consensusNetwork).to.equal('regtest');
        expect(makeTracker('litecoin-testnet').consensusNetwork).to.equal('testnet');
    });

    it('accepts the shipped mainnet coin files without skipping verification', function () {
        expect(coins.verifyConsensusPin('mainnet')).to.deep.equal({ ok: true, skipped: false });
    });

    it('passes on the vendored bundle for every network', function () {
        for (const net of coins.NETWORKS)
            expect(coins.verifyConsensusPin(net)).to.deep.equal({ ok: true, skipped: false });
    });

    for (const tick of coins.ALLOWED_COINS) {
        it(`refuses a tampered ${tick} mainnet consensus subset`, function () {
            const tamperedCoins = loadCoinsWithTamperedMainnetCoin(tick);
            expect(() => tamperedCoins.verifyConsensusPin('mainnet'))
                .to.throw(`CONSENSUS CONFIG PIN MISMATCH for ${tick}/mainnet`);
        });
    }

    it('halts fail-closed on a pin mismatch, before any node connector or DB handle', function () {
        const stub = sinon.stub(coins, 'verifyConsensusPin')
            .throws(new Error('CONSENSUS CONFIG PIN MISMATCH (test)'));
        expect(() => makeTracker('dogecoin-regtest')).to.throw(/CONSENSUS CONFIG PIN MISMATCH/);
        expect(stub.calledOnceWithExactly('regtest')).to.equal(true);
    });

    it('runs the pin check before the WIRE_FORMAT auxPow decision', function () {
        // Ordering matters: auxPow gates how every DOGE block's bytes are fetched
        // and stripped, so the pin must be proved before that field is read.
        const src = fs.readFileSync(
            path.join(__dirname, '../../src/XChainUtxoTracker.js'), 'utf8');
        const pinAt = src.indexOf("verifyConsensusPin(this.consensusNetwork)");
        const auxAt = src.indexOf('this.auxPow = WIRE_FORMAT[');
        expect(pinAt).to.be.greaterThan(-1);
        expect(auxAt).to.be.greaterThan(-1);
        expect(pinAt).to.be.lessThan(auxAt);
    });

    it('the standalone bulk seeder verifies the pin too', function () {
        // Scoped to main(), because dump.js declares the WIRE_FORMAT-reading
        // helpers above main() and textual order across the whole file is not
        // execution order.
        const src = fs.readFileSync(
            path.join(__dirname, '../../src/bulk_sync/dump.js'), 'utf8');
        const main = src.slice(src.indexOf('async function main()'));
        expect(main).to.not.equal('');
        const pinAt = main.indexOf('coins.verifyConsensusPin(args.netName)');
        const connectorAt = main.indexOf('new BlockchainConnector(');
        expect(pinAt).to.be.greaterThan(-1);
        expect(connectorAt).to.be.greaterThan(-1);
        expect(pinAt).to.be.lessThan(connectorAt);
    });
});
