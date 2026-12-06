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

// Every server the tracker API opens bounds how long a request and its headers may take.
// startApi runs for real over a stub tracker, and every server that begins listening during
// the call is recorded, so a listener added later is checked here with no test edit. Node's
// defaults (five minutes for a request) let one slow client hold a socket that long.

const assert = require('assert');
const net = require('net');
const sinon = require('sinon');
const { startApi } = require('../../../src/api/startup.js');
const { createTestConfig, createMockTracker } = require('../api.test/support/test_app.js');

const CEILINGS = { requestTimeout: 120 * 1000, headersTimeout: 60 * 1000 };
const PROCESS_EVENTS = ['SIGTERM', 'SIGINT'];

async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

// Runs startApi and answers every server that started listening during it.
async function listenersOfStartApi() {
  const config = createTestConfig(createMockTracker(sinon), '', { UTXO_TRACKER_API_PORT: await freePort() });
  const before = new Map(PROCESS_EVENTS.map((e) => [e, new Set(process.listeners(e))]));
  const opened = [];
  const realListen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...args) { opened.push(this); return Reflect.apply(realListen, this, args); };
  try {
    await startApi(config);
  } finally {
    net.Server.prototype.listen = realListen;
    for (const event of PROCESS_EVENTS) {
      for (const fn of process.listeners(event)) if (!before.get(event).has(fn)) process.removeListener(event, fn);
    }
  }
  return opened;
}

describe('utxo-tracker API listener lifetimes', function () {
  this.timeout(20000);

  it('bounds requestTimeout and headersTimeout on every server startApi opens', async function () {
    const servers = await listenersOfStartApi();
    try {
      assert.ok(servers.length > 0, 'startApi opened no listening server');
      for (const [i, server] of servers.entries()) {
        for (const [field, ceiling] of Object.entries(CEILINGS)) {
          const value = server[field];
          assert.ok(Number.isFinite(value) && value > 0 && value <= ceiling,
            'server ' + i + ' ' + field + ' is ' + value + ', not in (0, ' + ceiling + ']');
        }
      }
    } finally {
      for (const server of servers) {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close();
      }
    }
  });
});
