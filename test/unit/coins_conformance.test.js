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

// Per-repo coin-registry conformance guard. The coin registry is
// consensus-critical and vendored byte-identically from canonical
// xchain-hub/src/coins into every consumer repo, so a consumer-only edit could
// silently fork from the canonical hub without failing that repo's own CI.
// This suite checks CONFORMANCE (vendored pin matches the vendored files'
// consensusHash) and IDENTITY (vendored files byte-match the canonical
// xchain-hub copy). When the sibling xchain-hub checkout is absent, the
// identity tier skips instead of failing; set XCHAIN_REQUIRE_SIBLINGS=1 in CI
// so a missing sibling hard-fails instead of going green by skip.
//
// The registry is five files (BTC, LTC, DOGE, index.js, consensus_pin.js), and
// the two tiers catch different edits: conformance catches a pin and a coin
// file that were not changed in lockstep, identity catches any consumer-only
// edit, even a self-consistent one. XCHAIN_HUB_DIR points the identity tier at
// a hub checkout that is not beside this one.

const assert = require('assert');
const fs     = require('fs');
const path   = require('path');
const { siblingCheckout, skipOrFail } = require('../helpers/sibling_checkout.js');

const coins = require('../../src/coins');
const { CONSENSUS_CONFIG_PIN } = require('../../src/coins/consensus_pin.js');

const LOCAL_COINS_DIR = path.join(__dirname, '..', '..', 'src', 'coins');
const HUB_DIR   = process.env.XCHAIN_HUB_DIR || path.join(__dirname, '../../../xchain-hub');
const CANON_DIR = path.join(HUB_DIR, 'src', 'coins');
const CANON_VERDICT = siblingCheckout(__dirname, CANON_DIR);

// Keep in lockstep with FILES in xchain-hub/bin/sync-coins.sh.
const VENDORED_FILES = ['BTC.js', 'LTC.js', 'DOGE.js', 'index.js', 'consensus_pin.js'];

describe('coin-registry conformance (vendored copy) @regression', function(){

    describe('pin == consensusHash over the vendored files', function(){
        for(const net of coins.NETWORKS){
            const pin = CONSENSUS_CONFIG_PIN[net];
            for(const tick of coins.ALLOWED_COINS){
                it(`${tick}/${net} vendored pin matches the vendored consensusHash`, function(){
                    assert.ok(pin && typeof pin === 'object', `${net} must be armed`);
                    assert.ok(pin[tick], `${tick}/${net} has no pin on an armed network; every ALLOWED_COINS coin must be pinned`);
                    assert.strictEqual(coins.consensusHash(tick, net), String(pin[tick]).toLowerCase());
                });
            }
        }
        it('mainnet pins cover every shipped coin', function(){
            assert.deepStrictEqual(Object.keys(CONSENSUS_CONFIG_PIN.mainnet).sort(), [...coins.ALLOWED_COINS].sort());
        });
        it('verifyConsensusPin passes for every network on the vendored bundle', function(){
            for(const net of coins.NETWORKS)
                assert.deepStrictEqual(coins.verifyConsensusPin(net), { ok: true, skipped: false });
        });
    });

    // Every registered coin must declare a block/tx wire-serialization family
    // (wireFormat). The tracker keys AuxPoW stripping on it ('auxpow') and the
    // decoder keys its parse path on it. A coin file missing the field makes
    // WIRE_FORMAT[tick] undefined, which silently leaves the AuxPoW fetch path
    // OFF for a merge-mined chain (a plain-parser wedge on its first merged-mined
    // block), so require it declared as a handled family here — the same class of
    // per-coin capability guard as supportsSegwit.
    describe('every coin declares a handled wireFormat', function(){
        const HANDLED_WIRE_FORMATS = new Set(['default', 'mweb', 'auxpow']);
        for(const tick of coins.ALLOWED_COINS){
            it(`${tick} declares a handled wireFormat`, function(){
                const wf = coins.WIRE_FORMAT[tick];
                assert.ok(HANDLED_WIRE_FORMATS.has(wf),
                    `${tick} must declare wireFormat as one of default/mweb/auxpow (got ${JSON.stringify(wf)})`);
            });
        }
    });

    describe('byte-identity to canonical xchain-hub/src/coins', function(){
        before(function(){
            if(!CANON_VERDICT.usable)
                return skipOrFail(this, CANON_VERDICT, 'the canonical coin-registry guard');
        });

        VENDORED_FILES.forEach(function(f){
            it(f + ' is byte-identical to the canonical xchain-hub copy', function(){
                const local = fs.readFileSync(path.join(LOCAL_COINS_DIR, f), 'utf8');
                const canon = fs.readFileSync(path.join(CANON_DIR, f), 'utf8');
                assert.strictEqual(local, canon,
                    f + ' drifted from canonical xchain-hub/src/coins; run xchain-hub/bin/sync-coins.sh to resync');
            });
        });
    });
});
