'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cdp = require('../lib/cdp');

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

const TARGET = {
  id: 'page-1',
  type: 'page',
  title: 'Discord',
  url: 'https://discord.com/channels/@me',
  webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/page-1',
};

test('discoverTargets probes hosts in order and keeps only Discord page targets', async () => {
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(String(url));
    if (String(url).includes('9222')) throw new Error('ECONNREFUSED');
    return jsonResponse([
      TARGET,
      { ...TARGET, id: 'worker-1', type: 'service_worker', url: 'https://discord.com/sw.js' },
      { ...TARGET, id: 'page-2', url: 'https://example.com/' },
      { ...TARGET, id: 'page-3', webSocketDebuggerUrl: undefined },
    ]);
  };

  const targets = await cdp.discoverTargets({ fetchImpl, timeoutMs: 50 });
  assert.deepEqual(requested, [
    'http://127.0.0.1:9222/json/list',
    'http://127.0.0.1:9223/json/list',
  ]);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].id, 'page-1');
  assert.equal(targets[0].webSocketDebuggerUrl, TARGET.webSocketDebuggerUrl);
});

test('discoverTargets returns an empty list when every host is unreachable', async () => {
  const fetchImpl = async () => { throw new Error('ECONNREFUSED'); };
  assert.deepEqual(await cdp.discoverTargets({ fetchImpl, timeoutMs: 50 }), []);
});

test('discoverTargets honors an explicit CDP_URL http endpoint without probing', async () => {
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(String(url));
    return jsonResponse([TARGET]);
  };
  const targets = await cdp.discoverTargets({ fetchImpl, cdpUrl: '127.0.0.1:9333' });
  assert.deepEqual(requested, ['http://127.0.0.1:9333/json/list']);
  assert.equal(targets[0].host, '127.0.0.1:9333');
});

test('discoverTargets uses an explicit ws:// CDP_URL directly', async () => {
  const fetchImpl = async () => { throw new Error('should not fetch'); };
  const targets = await cdp.discoverTargets({ fetchImpl, cdpUrl: 'ws://127.0.0.1:9444/devtools/page/x' });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].webSocketDebuggerUrl, 'ws://127.0.0.1:9444/devtools/page/x');
});

test('discoverTargets times out a hanging host instead of hanging', async () => {
  const fetchImpl = () => new Promise(() => {});
  const started = Date.now();
  const targets = await cdp.discoverTargets({ fetchImpl, hosts: ['127.0.0.1:9222'], timeoutMs: 20 });
  assert.deepEqual(targets, []);
  assert.ok(Date.now() - started < 2000);
});
