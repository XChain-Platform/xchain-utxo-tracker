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
const sinon = require('sinon');
const supertest = require('supertest');
const { createTestApp, createMockTracker } = require('./support/test_app');

describe('in-flight body byte budget floor', function () {
    it('falls back instead of refusing every non-empty POST below one parser reservation', async function () {
        const tracker = createMockTracker(sinon);
        const app = createTestApp(tracker, 'secret-key', {
            UTXO_TRACKER_MAX_IN_FLIGHT_BODY_BYTES: 1024
        });
        const response = await supertest(app).post('/').send({
            jsonrpc: '2.0', id: 1, method: 'getbootstrap', params: []
        });
        expect(response.status).to.not.equal(429);
        expect(response.body.code).to.not.equal('SERVER_BUSY');
    });
});
