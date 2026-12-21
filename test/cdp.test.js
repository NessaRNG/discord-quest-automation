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

class FakeWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.sent = [];
    this.listeners = new Map();
    this.closed = false;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => this.emit('open', {}));
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
  }

  emit(type, event) {
    for (const handler of this.listeners.get(type) || []) handler(event);
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.closed = true;
    this.emit('close', {});
  }

  respond(id, result) {
    this.emit('message', { data: JSON.stringify({ id, result }) });
  }

  respondError(id, message, code) {
    this.emit('message', { data: JSON.stringify({ id, error: { message, code } }) });
  }

  pushEvent(method, params) {
    this.emit('message', { data: JSON.stringify({ method, params }) });
  }
}

const lastSocket = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

test('connectCdp rejects with CdpUnsupportedError when no WebSocket exists', async () => {
  await assert.rejects(
    cdp.connectCdp('ws://127.0.0.1:1/x', { webSocketImpl: null }),
    (error) => error instanceof cdp.CdpUnsupportedError
  );
});

test('connectCdp correlates out-of-order responses and dispatches events', async () => {
  const connection = await cdp.connectCdp('ws://127.0.0.1:1/x', { webSocketImpl: FakeWebSocket });
  const socket = lastSocket();
  const events = [];
  const handler = (params) => events.push(params);
  connection.on('Network.requestWillBeSent', handler);

  const first = connection.send('Page.enable');
  const second = connection.send('Network.enable');
  assert.deepEqual(socket.sent.map((m) => m.method), ['Page.enable', 'Network.enable']);

  socket.respond(socket.sent[1].id, { ok: 'second' });
  socket.respond(socket.sent[0].id, { ok: 'first' });
  assert.deepEqual(await first, { ok: 'first' });
  assert.deepEqual(await second, { ok: 'second' });

  socket.pushEvent('Network.requestWillBeSent', { requestId: '1' });
  assert.deepEqual(events, [{ requestId: '1' }]);
  connection.off('Network.requestWillBeSent', handler);
  socket.pushEvent('Network.requestWillBeSent', { requestId: '2' });
  assert.equal(events.length, 1);
  connection.close();
});

test('connectCdp rejects CDP error responses with CdpError', async () => {
  const connection = await cdp.connectCdp('ws://127.0.0.1:1/x', { webSocketImpl: FakeWebSocket });
  const socket = lastSocket();
  const pending = connection.send('Page.reload');
  socket.respondError(socket.sent[0].id, 'Method not found', -32601);
  await assert.rejects(pending, (error) =>
    error instanceof cdp.CdpError && error.code === -32601 && /Method not found/.test(error.message));
  connection.close();
});

test('connectCdp closes the socket when the handshake times out', async () => {
  class SilentWebSocket {
    static instances = [];
    constructor() {
      this.closed = false;
      this.listeners = new Map();
      SilentWebSocket.instances.push(this);
    }
    addEventListener(type, handler) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(handler);
    }
    send() {}
    close() { this.closed = true; }
  }
  await assert.rejects(
    cdp.connectCdp('ws://127.0.0.1:1/x', { webSocketImpl: SilentWebSocket, timeoutMs: 10 }),
    (error) => error instanceof cdp.CdpTimeoutError
  );
  assert.equal(SilentWebSocket.instances[0].closed, true);
});

test('connectCdp rejects pending requests on timeout and on close', async () => {
  const connection = await cdp.connectCdp('ws://127.0.0.1:1/x', { webSocketImpl: FakeWebSocket });
  const socket = lastSocket();
  await assert.rejects(
    connection.send('Page.enable', {}, { timeoutMs: 10 }),
    (error) => error instanceof cdp.CdpTimeoutError
  );
  const pending = connection.send('Page.enable');
  connection.close();
  await assert.rejects(pending, (error) => error instanceof cdp.CdpClosedError);
  assert.equal(socket.closed, true);
});
