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
 * Rate-limit refusal logger twin parity
 ********************************************************************/

'use strict';

const { expect } = require('chai');
const path = require('path');
const { siblingCheckout, skipOrFail } = require('../../helpers/sibling_checkout.js');

const LocalRateLimitLog = require('../../../src/server/rate_limit_log.js');
const ENCODER_DIR = process.env.XCHAIN_ENCODER_DIR ||
    path.join(__dirname, '../../../../xchain-encoder');
const ENCODER_FILE = path.join(ENCODER_DIR, 'src', 'server', 'rate_limit_log.js');
const ENCODER_VERDICT = siblingCheckout(__dirname, ENCODER_FILE);

function drive(limitedHandler) {
    const trace = { logs: [], statuses: [], bodies: [], arms: [], clears: [] };
    const callbacks = new Map();
    let clock = 1000;
    let nextTimerId = 1;
    const message = { error: 'slow down' };
    const response = {
        status(code) {
            trace.statuses.push(code);
            return this;
        },
        json(body) {
            trace.bodies.push(body);
            return this;
        },
    };
    const setTimer = (callback, delay) => {
        const arm = { id: nextTimerId++, delay, unrefs: 0 };
        const handle = { id: arm.id, unref: () => { arm.unrefs++; } };
        callbacks.set(handle.id, callback);
        trace.arms.push(arm);
        return handle;
    };
    const clearTimer = (handle) => {
        trace.clears.push(handle.id);
        callbacks.delete(handle.id);
    };
    const refuseAt = (at) => {
        clock = at;
        handler({}, response, null, {});
    };
    const fireAt = (id, at) => {
        clock = at;
        const callback = callbacks.get(id);
        if (!callback) throw new Error('timer ' + id + ' was not armed');
        callbacks.delete(id);
        callback();
    };
    const handler = limitedHandler({
        service: 'tracker edge', name: 'burst', envVar: 'RATE_LIMIT_RPM',
        limit: 17, windowMs: 2500, message,
        log: (line) => trace.logs.push(line), now: () => clock,
        setTimer, clearTimer,
    });

    refuseAt(1000);
    refuseAt(1200);
    refuseAt(1800);
    refuseAt(3500);
    refuseAt(3600);
    refuseAt(4000);
    fireAt(2, 6000);
    refuseAt(15000);
    return trace;
}

function expectedTrace() {
    const prefix = 'tracker edge rate limit [burst]: ';
    const suffix = ' (limit 17/3 s); raise RATE_LIMIT_RPM if this is legitimate traffic';
    return {
        logs: [
            prefix + '1 request refused in the last 3 s' + suffix,
            prefix + '3 requests refused in the last 3 s' + suffix,
            prefix + '2 requests refused in the last 3 s' + suffix,
            prefix + '1 request refused in the last 3 s' + suffix,
        ],
        statuses: Array(7).fill(429),
        bodies: Array(7).fill({ error: 'slow down' }),
        arms: [
            { id: 1, delay: 2300, unrefs: 1 },
            { id: 2, delay: 2400, unrefs: 1 },
        ],
        clears: [1],
    };
}

describe('rate-limit refusal logger twin parity with xchain-encoder @regression', function () {
    let EncoderRateLimitLog;

    before(function () {
        if (!ENCODER_VERDICT.usable)
            return skipOrFail(this, ENCODER_VERDICT, 'the tracker/encoder rate-limit logger parity check');
        EncoderRateLimitLog = require(ENCODER_VERDICT.path);
    });

    it('exports exactly the same names', function () {
        expect(Object.keys(LocalRateLimitLog).sort()).to.deep.equal(
            Object.keys(EncoderRateLimitLog).sort()
        );
    });

    it('keeps refusal lines, responses, and timer behavior aligned', function () {
        const local = drive(LocalRateLimitLog.limitedHandler);
        const encoder = drive(EncoderRateLimitLog.limitedHandler);
        expect(local).to.deep.equal(expectedTrace());
        expect(encoder).to.deep.equal(local);
    });
});
