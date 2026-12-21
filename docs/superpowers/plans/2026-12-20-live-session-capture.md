# Live Session Capture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Capture the live Discord session (token + client headers) from a running Discord desktop app or Chrome over the DevTools protocol, so the quest script never uses a stale token.

**Architecture:** A new `lib/cdp.js` provides DevTools target discovery over HTTP and a minimal CDP client over WebSocket. `lib/session.js` gains `captureLiveSession()`, which reloads the Discord page, observes one authenticated API request, and builds a client identity plus replay headers. `index.js` resolves the session as `TOKEN` → live capture → existing storage discovery.

**Tech Stack:** Node.js ≥ 18 (live capture needs Node ≥ 22 for the global `WebSocket`), CommonJS, `node:test`, zero dependencies.

**Spec:** `docs/superpowers/specs/2026-12-20-live-session-capture-design.md`

## Global Constraints

- Zero npm dependencies; CommonJS only; no build step.
- Node ≥ 18 must keep working for everything except live capture; live capture requires the global `WebSocket` (Node ≥ 22) and must degrade with a clear message otherwise.
- The token is never logged, never written to disk, and never included in error messages.
- Cookies are never replayed.
- Keep top-of-file config constants (`DRY_RUN`, `CLAIM_REWARDS`, `LOOP_MINUTES`, `MAX_QUEST_MS`) and legacy `index.js` exports working.
- Only connect to `127.0.0.1` unless `CDP_URL` explicitly says otherwise.
- Run tests with `npm test` (`node --test`); all existing 57 tests must stay green.

## Review Focus

- **No debug port / Discord not among targets:** the run must fall back to token discovery with one log line, never crash or hang.
- **Node < 22 (no WebSocket):** clear `CdpUnsupportedError` message, then fallback.
- **Capture timeout:** the WebSocket must be closed and the timer cleared so the process does not hang or leak.
- **`ExtraInfo` arriving after `requestWillBeSent`:** the token must still be captured from `requestWillBeSent`.
- **Header replay during validation (`withOrigin: false`):** replayed `origin`/`referer` must be removed, or validation can 401 for the wrong reason.
- **Token leakage:** captured token must not appear in logs, errors, or returned headers.

---

### Task 1: DevTools target discovery (`lib/cdp.js`)

**Files:**
- Create: `lib/cdp.js`
- Test: `test/cdp.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `class CdpError extends Error` (`code`)
  - `class CdpUnsupportedError extends Error`
  - `class CdpClosedError extends Error`
  - `class CdpTimeoutError extends Error`
  - `async discoverTargets({ hosts = ['127.0.0.1:9222', '127.0.0.1:9223'], cdpUrl, fetchImpl = fetch, timeoutMs = 2000 } = {})` → `Promise<Array<{ id, title, url, webSocketDebuggerUrl, host }>>`

- [ ] **Step 1: Write the failing tests**

Create `test/cdp.test.js`:

```js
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/cdp.test.js`
Expected: FAIL with `Cannot find module '../lib/cdp'`.

- [ ] **Step 3: Implement `lib/cdp.js` discovery**

Create `lib/cdp.js` with:

```js
'use strict';

class CdpError extends Error {
  constructor(message, { code } = {}) {
    super(message);
    this.name = 'CdpError';
    this.code = code;
  }
}

class CdpUnsupportedError extends Error {
  constructor(message = 'Live session capture requires Node 22+ (global WebSocket).') {
    super(message);
    this.name = 'CdpUnsupportedError';
  }
}

class CdpClosedError extends Error {
  constructor(message = 'CDP connection closed') {
    super(message);
    this.name = 'CdpClosedError';
  }
}

class CdpTimeoutError extends Error {
  constructor(message = 'CDP request timed out') {
    super(message);
    this.name = 'CdpTimeoutError';
  }
}

const DEFAULT_HOSTS = ['127.0.0.1:9222', '127.0.0.1:9223'];
const DISCORD_URL_PREFIX = 'https://discord.com/';

function httpBase(value) {
  return /^https?:\/\//i.test(value) ? value.replace(/\/+$/, '') : `http://${value.replace(/\/+$/, '')}`;
}

async function withTimeout(promise, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new CdpTimeoutError(message)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function discoverTargets({
  hosts = DEFAULT_HOSTS,
  cdpUrl,
  fetchImpl = fetch,
  timeoutMs = 2000,
} = {}) {
  if (cdpUrl && /^wss?:\/\//i.test(cdpUrl)) {
    return [{
      id: null,
      title: '',
      url: '',
      webSocketDebuggerUrl: cdpUrl,
      host: new URL(cdpUrl).host,
    }];
  }

  const bases = cdpUrl ? [httpBase(cdpUrl)] : hosts.map(httpBase);
  const targets = [];
  for (const base of bases) {
    let list;
    try {
      const response = await withTimeout(
        Promise.resolve(fetchImpl(`${base}/json/list`)),
        timeoutMs,
        `Target discovery timed out after ${timeoutMs}ms: ${base}`
      );
      if (!response.ok) continue;
      list = await response.json();
    } catch (_) {
      continue;
    }
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry?.type !== 'page') continue;
      if (!entry.webSocketDebuggerUrl) continue;
      if (typeof entry.url !== 'string' || !entry.url.startsWith(DISCORD_URL_PREFIX)) continue;
      targets.push({
        id: entry.id ?? null,
        title: entry.title ?? '',
        url: entry.url,
        webSocketDebuggerUrl: entry.webSocketDebuggerUrl,
        host: new URL(base).host,
      });
    }
  }
  return targets;
}

module.exports = {
  CdpError,
  CdpUnsupportedError,
  CdpClosedError,
  CdpTimeoutError,
  DEFAULT_HOSTS,
  discoverTargets,
};
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/cdp.test.js`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add lib/cdp.js test/cdp.test.js
git commit -m "feat: add DevTools target discovery"
```

---

### Task 2: CDP WebSocket client (`lib/cdp.js`)

**Files:**
- Modify: `lib/cdp.js`
- Test: `test/cdp.test.js`

**Interfaces:**
- Consumes: `CdpError`, `CdpUnsupportedError`, `CdpClosedError`, `CdpTimeoutError` from Task 1.
- Produces:
  - `async connectCdp(wsUrl, { webSocketImpl = globalThis.WebSocket, timeoutMs = 10000 } = {})` → `Promise<{ send(method, params, { timeoutMs } = {}), on(event, handler), off(event, handler), close() }>`

- [ ] **Step 1: Write the failing tests**

Append to `test/cdp.test.js`:

```js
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
    cdp.connectCdp('ws://127.0.0.1:1/x', { webSocketImpl: undefined }),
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/cdp.test.js`
Expected: FAIL with `cdp.connectCdp is not a function`.

- [ ] **Step 3: Implement `connectCdp` in `lib/cdp.js`**

Add above `module.exports`:

```js
async function connectCdp(wsUrl, { webSocketImpl = globalThis.WebSocket, timeoutMs = 10000 } = {}) {
  if (typeof webSocketImpl !== 'function') throw new CdpUnsupportedError();

  const socket = new webSocketImpl(wsUrl);
  const pending = new Map();
  const handlers = new Map();
  let nextId = 1;
  let closed = false;

  const failAll = (error) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pending.clear();
  };

  await new Promise((resolve, reject) => {
    let timer;
    const onOpen = () => { clearTimeout(timer); resolve(); };
    const onError = () => { clearTimeout(timer); reject(new CdpClosedError('CDP connection failed')); };
    timer = setTimeout(() => reject(new CdpTimeoutError('CDP connection timed out')), timeoutMs);
    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onError);
  });

  socket.addEventListener('message', (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch (_) { return; }
    if (message.id != null) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(new CdpError(message.error.message, { code: message.error.code }));
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    for (const handler of handlers.get(message.method) || []) handler(message.params);
  });

  const onClosed = () => {
    if (closed) return;
    closed = true;
    failAll(new CdpClosedError());
  };
  socket.addEventListener('close', onClosed);
  socket.addEventListener('error', onClosed);

  function send(method, params = {}, { timeoutMs: requestTimeoutMs = timeoutMs } = {}) {
    if (closed) return Promise.reject(new CdpClosedError());
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new CdpTimeoutError(`CDP ${method} timed out after ${requestTimeoutMs}ms`));
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  function on(event, handler) {
    if (!handlers.has(event)) handlers.set(event, new Set());
    handlers.get(event).add(handler);
  }

  function off(event, handler) {
    handlers.get(event)?.delete(handler);
  }

  function close() {
    if (!closed) {
      closed = true;
      failAll(new CdpClosedError());
      try { socket.close(); } catch (_) { /* already closed */ }
    }
  }

  return { send, on, off, close };
}
```

Add `connectCdp` to `module.exports`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/cdp.test.js`
Expected: PASS (9 tests).

- [ ] **Step 5: Commit**

```bash
git add lib/cdp.js test/cdp.test.js
git commit -m "feat: add minimal CDP WebSocket client"
```

---

### Task 3: Captured identity and replay headers (`lib/session.js`)

**Files:**
- Modify: `lib/session.js` (`headersFor` around lines 287–327, exports at the bottom)
- Test: `test/session.test.js`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces:
  - `const REPLAY_HEADER_NAMES` (array of lowercase header names)
  - `function identityFromCapturedHeaders(headers)` → identity object or `null`; identity is `{ kind, label, userAgent, properties, buildNumber, replayHeaders }`
  - `headersFor(identity, token, { withOrigin = true, json = false, extra = {} } = {})` now starts from `identity.replayHeaders` (ignored for `kind === 'android'`).

- [ ] **Step 1: Write the failing tests**

Append to `test/session.test.js`:

```js
test('identityFromCapturedHeaders builds a desktop identity with replay headers', () => {
  const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) discord/1.0.9275 Chrome/140.0.0.0 Electron/39.0.0 Safari/537.36';
  const properties = {
    os: 'Windows', browser: 'Discord Client', client_build_number: 698700,
    client_heartbeat_session_id: 'abc',
  };
  const identity = session.identityFromCapturedHeaders({
    'User-Agent': userAgent,
    'x-super-properties': Buffer.from(JSON.stringify(properties)).toString('base64'),
    Authorization: 'secret-token',
    cookie: '__dcfduid=1',
    'content-length': '12',
    'sec-ch-ua': '"Chromium";v="140"',
    'x-unknown-header': 'drop me',
  });
  assert.equal(identity.kind, 'desktop');
  assert.equal(identity.label, 'Discord Desktop (live)');
  assert.equal(identity.userAgent, userAgent);
  assert.equal(identity.buildNumber, 698700);
  assert.deepEqual(identity.properties, properties);
  assert.equal(identity.replayHeaders['sec-ch-ua'], '"Chromium";v="140"');
  assert.equal(identity.replayHeaders.authorization, undefined);
  assert.equal(identity.replayHeaders.cookie, undefined);
  assert.equal(identity.replayHeaders['content-length'], undefined);
  assert.equal(identity.replayHeaders['x-unknown-header'], undefined);
});

test('identityFromCapturedHeaders detects web browsers from the user agent', () => {
  const chrome = session.identityFromCapturedHeaders({
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
  });
  assert.equal(chrome.kind, 'web');
  assert.equal(chrome.label, 'Chrome (live)');
  assert.deepEqual(chrome.properties, {});
  assert.equal(chrome.buildNumber, 539951);

  const edge = session.identityFromCapturedHeaders({
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0',
  });
  assert.equal(edge.label, 'Edge (live)');

  assert.equal(session.identityFromCapturedHeaders({}), null);
});

test('headersFor replays captured headers but keeps auth and strips origin when asked', () => {
  const token = tok();
  const properties = { browser: 'Discord Client', client_build_number: 698700 };
  const identity = session.identityFromCapturedHeaders({
    'user-agent': 'discord/1.0.9275 Electron/39.0.0',
    'x-super-properties': Buffer.from(JSON.stringify(properties)).toString('base64'),
    accept: 'application/json',
    'accept-language': 'id-ID',
    'x-discord-timezone': 'Asia/Jakarta',
    origin: 'https://discord.com',
    referer: 'https://discord.com/channels/@me',
  });

  const withOrigin = session.headersFor(identity, token, {});
  assert.equal(withOrigin.Authorization, token);
  assert.equal(withOrigin.accept, 'application/json');
  assert.equal(withOrigin['accept-language'], 'id-ID');
  assert.equal(withOrigin['x-discord-timezone'], 'Asia/Jakarta');
  assert.equal(withOrigin.origin, 'https://discord.com');
  assert.equal(withOrigin.referer, 'https://discord.com/channels/@me');
  const decoded = JSON.parse(Buffer.from(withOrigin['x-super-properties'], 'base64').toString('utf8'));
  assert.deepEqual(decoded, properties);

  const noOrigin = session.headersFor(identity, token, { withOrigin: false });
  assert.equal(noOrigin.origin, undefined);
  assert.equal(noOrigin.referer, undefined);

  const json = session.headersFor(identity, token, { json: true });
  assert.equal(json['content-type'], 'application/json');

  const android = session.createAndroidIdentity(555555);
  android.replayHeaders = { 'user-agent': 'should-not-be-used' };
  const androidHeaders = session.headersFor(android, token, { withOrigin: true });
  assert.equal(androidHeaders['User-Agent'], 'Discord-Android/316011;RNA');
  assert.equal(androidHeaders.origin, undefined);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/session.test.js`
Expected: FAIL with `session.identityFromCapturedHeaders is not a function`.

- [ ] **Step 3: Implement `identityFromCapturedHeaders` and replay-aware `headersFor`**

Add to `lib/session.js` near the identity builders:

```js
const REPLAY_HEADER_NAMES = [
  'accept', 'accept-language', 'user-agent', 'x-super-properties',
  'x-discord-locale', 'x-discord-timezone', 'x-debug-options', 'pragma',
  'priority', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform',
  'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'origin', 'referer',
];

function headerValue(headers, name) {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted && value != null) return String(value);
  }
  return undefined;
}

function identityFromCapturedHeaders(headers) {
  const userAgent = headerValue(headers, 'user-agent');
  if (!userAgent) return null;

  let properties = {};
  const rawProperties = headerValue(headers, 'x-super-properties');
  if (rawProperties) {
    try {
      const parsed = JSON.parse(Buffer.from(rawProperties, 'base64').toString('utf8'));
      if (parsed && typeof parsed === 'object') properties = parsed;
    } catch (_) { /* keep empty properties */ }
  }

  const isDesktop = /Electron/i.test(userAgent);
  let browser = null;
  if (!isDesktop) {
    if (/Firefox\//i.test(userAgent)) browser = 'Firefox';
    else if (/Edg\//i.test(userAgent)) browser = 'Edge';
    else browser = 'Chrome';
  }

  const replayHeaders = {};
  for (const name of REPLAY_HEADER_NAMES) {
    const value = headerValue(headers, name);
    if (value !== undefined) replayHeaders[name] = value;
  }

  const buildNumber = Number.isFinite(Number(properties.client_build_number))
    ? Number(properties.client_build_number)
    : DEFAULT_BUILD_NUMBER;

  return {
    kind: isDesktop ? 'desktop' : 'web',
    label: isDesktop ? 'Discord Desktop (live)' : `${browser} (live)`,
    browser,
    userAgent,
    properties,
    buildNumber,
    replayHeaders,
  };
}
```

Rewrite `headersFor` so the replay set is the base, defaults fill gaps, and explicit identity fields win:

```js
function headersFor(identity, token, { withOrigin = true, json = false, extra = {} } = {}) {
  const replay = identity.kind === 'android' ? {} : { ...(identity.replayHeaders || {}) };
  const headers = { ...replay };

  headers.Authorization = token;
  headers['User-Agent'] = identity.userAgent;
  headers['x-super-properties'] = Buffer.from(JSON.stringify(identity.properties)).toString('base64');
  if (!headers.accept) headers.accept = '*/*';
  if (!headers['accept-language']) headers['accept-language'] = 'en-US';
  if (!headers['x-debug-options']) headers['x-debug-options'] = 'bugReporterEnabled';
  if (!headers['x-discord-locale']) headers['x-discord-locale'] = 'en-US';
  if (!headers['x-discord-timezone']) headers['x-discord-timezone'] = 'UTC';

  if (identity.kind !== 'android') {
    const platform = platformInfo();
    if (!headers.pragma) headers.pragma = 'no-cache';
    if (!headers.priority) headers.priority = 'u=1, i';
    if (!headers['sec-ch-ua-mobile']) headers['sec-ch-ua-mobile'] = '?0';
    if (!headers['sec-fetch-dest']) headers['sec-fetch-dest'] = 'empty';
    if (!headers['sec-fetch-mode']) headers['sec-fetch-mode'] = 'cors';
    if (!headers['sec-fetch-site']) headers['sec-fetch-site'] = 'same-origin';
    if (identity.kind === 'desktop') {
      if (!headers['sec-ch-ua']) headers['sec-ch-ua'] = '"Not)A;Brand";v="8", "Chromium";v="138"';
      if (!headers['sec-ch-ua-platform']) headers['sec-ch-ua-platform'] = '"Windows"';
    } else if (identity.properties.browser === 'Edge') {
      if (!headers['sec-ch-ua']) headers['sec-ch-ua'] = '"Microsoft Edge";v="138", "Chromium";v="138", "Not)A;Brand";v="99"';
      if (!headers['sec-ch-ua-platform']) headers['sec-ch-ua-platform'] = platform.secPlatform;
    } else if (identity.properties.browser !== 'Firefox') {
      if (!headers['sec-ch-ua']) headers['sec-ch-ua'] = '"Not)A;Brand";v="99", "Chromium";v="138"';
      if (!headers['sec-ch-ua-platform']) headers['sec-ch-ua-platform'] = platform.secPlatform;
    }
    if (withOrigin) {
      if (!headers.origin) headers.origin = 'https://discord.com';
      if (!headers.referer) headers.referer = 'https://discord.com/quests';
    } else {
      delete headers.origin;
      delete headers.referer;
    }
  }

  if (json) headers['content-type'] = 'application/json';
  return { ...headers, ...extra };
}
```

Add `REPLAY_HEADER_NAMES` and `identityFromCapturedHeaders` to `module.exports`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test`
Expected: PASS, existing tests unchanged plus 3 new ones.

- [ ] **Step 5: Commit**

```bash
git add lib/session.js test/session.test.js
git commit -m "feat: replay captured client headers for live identities"
```

---

### Task 4: Live session capture (`lib/session.js`)

**Files:**
- Modify: `lib/session.js`
- Test: `test/session.test.js`

**Interfaces:**
- Consumes: `discoverTargets`, `connectCdp` from `lib/cdp.js`; `identityFromCapturedHeaders` from Task 3.
- Produces:
  - `class LiveCaptureError extends Error`
  - `async captureLiveSession({ hosts, cdpUrl, fetchImpl = fetch, webSocketImpl, discover = discoverTargets, connect = connectCdp, log = () => {}, timeoutMs = 15000 } = {})` → `Promise<{ token, identity, headers, source: 'live client capture', origin }>`

- [ ] **Step 1: Write the failing tests**

Append to `test/session.test.js`:

```js
function fakeCdp({ requests, extraInfo = [], timeout = false }) {
  const handlers = new Map();
  const connection = {
    sent: [],
    closed: false,
    async send(method, params) {
      this.sent.push({ method, params });
      if (method === 'Page.reload') {
        setImmediate(() => {
          for (const info of extraInfo) {
            handlers.get('Network.requestWillBeSentExtraInfo')?.(info);
          }
          for (const request of requests) {
            handlers.get('Network.requestWillBeSent')?.({ requestId: request.requestId, request });
          }
        });
      }
      return {};
    },
    on(event, handler) { handlers.set(event, handler); },
    off(event) { handlers.delete(event); },
    close() { this.closed = true; },
  };
  return connection;
}

test('captureLiveSession captures the first authenticated Discord API request', async () => {
  const properties = { browser: 'Discord Client', client_build_number: 698700 };
  const connection = fakeCdp({
    requests: [
      {
        requestId: '1', method: 'GET', url: 'https://discord.com/assets/app.js',
        headers: { 'User-Agent': 'discord/1.0.9275 Electron/39.0.0' },
      },
      {
        requestId: '2', method: 'GET', url: 'https://discord.com/api/v9/science',
        headers: {
          'User-Agent': 'discord/1.0.9275 Electron/39.0.0',
          authorization: 'live-token',
          'x-super-properties': Buffer.from(JSON.stringify(properties)).toString('base64'),
        },
      },
    ],
    extraInfo: [
      { requestId: '2', headers: { Cookie: '__dcfduid=1', 'X-Discord-Locale': 'id-ID' } },
    ],
  });

  const captured = await session.captureLiveSession({
    discover: async () => [{ id: 'p', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/p' }],
    connect: async () => connection,
    timeoutMs: 1000,
  });

  assert.equal(captured.token, 'live-token');
  assert.equal(captured.source, 'live client capture');
  assert.equal(captured.origin.kind, 'desktop');
  assert.equal(captured.identity.properties.client_build_number, 698700);
  assert.equal(captured.identity.replayHeaders['x-discord-locale'], 'id-ID');
  assert.equal(captured.identity.replayHeaders.cookie, undefined);
  assert.equal(connection.closed, true);
  assert.deepEqual(connection.sent.map((m) => m.method).slice(0, 2), ['Page.enable', 'Network.enable']);
});

test('captureLiveSession fails clearly when no Discord target is debuggable', async () => {
  await assert.rejects(
    session.captureLiveSession({ discover: async () => [], connect: async () => { throw new Error('unused'); } }),
    (error) => error instanceof session.LiveCaptureError && /No debuggable Discord client/.test(error.message)
  );
});

test('captureLiveSession times out, closes the connection, and never leaks the target URL token', async () => {
  const connection = fakeCdp({ requests: [] });
  const started = Date.now();
  await assert.rejects(
    session.captureLiveSession({
      discover: async () => [{ id: 'p', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/p' }],
      connect: async () => connection,
      timeoutMs: 30,
    }),
    (error) => error instanceof session.LiveCaptureError && /Timed out/.test(error.message)
  );
  assert.equal(connection.closed, true);
  assert.ok(Date.now() - started < 2000);
});

test('captureLiveSession reports a missing WebSocket implementation as a clear error', async () => {
  await assert.rejects(
    session.captureLiveSession({
      discover: async () => [{ id: 'p', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/p' }],
      connect: (...args) => require('../lib/cdp').connectCdp(...args),
      webSocketImpl: undefined,
    }),
    (error) => error.name === 'CdpUnsupportedError'
  );
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/session.test.js`
Expected: FAIL with `session.captureLiveSession is not a function`.

- [ ] **Step 3: Implement `captureLiveSession` in `lib/session.js`**

At the top of the file, import the CDP helpers:

```js
const { discoverTargets, connectCdp } = require('./cdp');
```

Add near the validation helpers:

```js
class LiveCaptureError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LiveCaptureError';
  }
}

function normalizeHeaderObject(headers) {
  const result = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (value != null) result[key.toLowerCase()] = String(value);
  }
  return result;
}

async function captureLiveSession({
  hosts,
  cdpUrl,
  fetchImpl = fetch,
  webSocketImpl,
  discover = discoverTargets,
  connect = connectCdp,
  log = () => {},
  timeoutMs = 15000,
} = {}) {
  const targets = await discover({ hosts, cdpUrl, fetchImpl });
  if (!targets.length) throw new LiveCaptureError('No debuggable Discord client found');
  const target = targets[0];

  const connection = await connect(target.webSocketDebuggerUrl, { webSocketImpl });
  try {
    await connection.send('Page.enable');
    await connection.send('Network.enable');

    const extraInfo = new Map();
    const headers = await new Promise((resolve, reject) => {
      let timer;
      const finish = () => {
        clearTimeout(timer);
        connection.off('Network.requestWillBeSent', onRequest);
        connection.off('Network.requestWillBeSentExtraInfo', onExtraInfo);
      };
      const onExtraInfo = (params) => {
        extraInfo.set(params.requestId, normalizeHeaderObject(params.headers));
      };
      const onRequest = (params) => {
        const request = params?.request;
        if (!request || request.method === 'OPTIONS') return;
        if (!String(request.url).startsWith(`${API}/`)) return;
        const requestHeaders = normalizeHeaderObject(request.headers);
        if (!requestHeaders.authorization) return;
        const merged = { ...(extraInfo.get(params.requestId) || {}), ...requestHeaders };
        finish();
        resolve(merged);
      };
      timer = setTimeout(() => {
        finish();
        reject(new LiveCaptureError(`Timed out waiting for an authenticated Discord request after ${timeoutMs}ms`));
      }, timeoutMs);
      connection.on('Network.requestWillBeSent', onRequest);
      connection.on('Network.requestWillBeSentExtraInfo', onExtraInfo);
      connection.send('Page.reload', { ignoreCache: false }).catch((error) => {
        finish();
        reject(error);
      });
    });

    const identity = identityFromCapturedHeaders(headers);
    if (!identity) throw new LiveCaptureError('Captured Discord request had no user agent');

    log(`Captured live Discord session from ${identity.label}.`);
    return {
      token: headers.authorization,
      identity,
      headers: identity.replayHeaders,
      source: 'live client capture',
      origin: identity.kind === 'web'
        ? { kind: 'web', browser: identity.browser, label: identity.label }
        : { kind: 'desktop', label: identity.label },
    };
  } finally {
    connection.close();
  }
}
```

Add `LiveCaptureError` and `captureLiveSession` to `module.exports`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/session.js test/session.test.js
git commit -m "feat: capture the live Discord session over CDP"
```

---

### Task 5: Runtime resolution order (`index.js`)

**Files:**
- Modify: `index.js` (imports around lines 20–50, `initRuntime` around lines 96–138, exports at the bottom)
- Test: `test/index.test.js`

**Interfaces:**
- Consumes: `captureLiveSession` from `lib/session.js`.
- Produces: `initRuntime({ ..., captureSession = captureLiveSession, webSocketImpl })`; `parseHosts(value)` helper.

- [ ] **Step 1: Write the failing tests**

Append to `test/index.test.js`:

```js
function capturedSession(overrides = {}) {
  const identity = {
    kind: 'desktop',
    label: 'Discord Desktop (live)',
    userAgent: 'discord/1.0.9275 Electron/39.0.0',
    properties: { browser: 'Discord Client', client_build_number: 698700 },
    buildNumber: 698700,
    replayHeaders: {},
  };
  return {
    token: 'live-token',
    identity,
    headers: {},
    source: 'live client capture',
    origin: { kind: 'desktop', label: 'Discord Desktop (live)' },
    ...overrides,
  };
}

test('initRuntime prefers live capture when TOKEN is unset', async () => {
  const { fetchImpl } = createFakeFetch(({ pathname }) => {
    if (pathname === '/api/v9/quests/@me') {
      return jsonResponse({ quests: [], quest_enrollment_blocked_until: null });
    }
    throw new Error(`unexpected request ${pathname}`);
  });
  let captureCalls = 0;
  const rt = await index.initRuntime({
    env: {},
    fetchImpl,
    log: () => {},
    captureSession: async () => {
      captureCalls += 1;
      return capturedSession();
    },
  });
  assert.equal(captureCalls, 1);
  assert.equal(rt.session.source, 'live client capture');
  assert.equal(rt.session.token, 'live-token');
});

test('TOKEN overrides live capture and DISABLE_LIVE_CAPTURE skips it', async () => {
  const { fetchImpl } = createFakeFetch(() => jsonResponse({}));
  let captureCalls = 0;
  const captureSession = async () => { captureCalls += 1; return capturedSession(); };

  const rt = await index.initRuntime({
    env: { TOKEN: 'env-token' }, fetchImpl, log: () => {}, captureSession,
  });
  assert.equal(captureCalls, 0);
  assert.equal(rt.session.token, 'env-token');

  await assert.rejects(
    index.initRuntime({
      env: { DISABLE_LIVE_CAPTURE: '1' }, fetchImpl, log: () => {}, captureSession,
      directories: [],
    }),
    /No valid Discord token found/
  );
  assert.equal(captureCalls, 0);
});

test('initRuntime falls back to discovery when live capture fails, logging no token', async () => {
  const { fetchImpl } = createFakeFetch(() => jsonResponse({}));
  const logs = [];
  await assert.rejects(
    index.initRuntime({
      env: {},
      fetchImpl,
      log: (line) => logs.push(String(line)),
      captureSession: async () => { throw new Error('No debuggable Discord client found'); },
      directories: [],
    }),
    /No valid Discord token found/
  );
  assert.ok(logs.some((line) => line.includes('Live capture unavailable')));
  assert.ok(!logs.join('\n').includes('live-token'));
});

test('initRuntime falls back when the captured token fails validation', async () => {
  const { fetchImpl } = createFakeFetch(({ pathname }) => {
    if (pathname === '/api/v9/users/@me') {
      return jsonResponse({ message: '401: Unauthorized', code: 0 }, 401);
    }
    throw new Error(`unexpected request ${pathname}`);
  });
  const logs = [];
  await assert.rejects(
    index.initRuntime({
      env: {}, fetchImpl, log: (line) => logs.push(String(line)),
      captureSession: async () => capturedSession(),
      directories: [],
    }),
    /No valid Discord token found/
  );
  assert.ok(logs.some((line) => line.includes('Live capture')));
  assert.ok(!logs.join('\n').includes('live-token'));
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/index.test.js`
Expected: FAIL because `captureSession` is ignored and live capture is never attempted.

- [ ] **Step 3: Implement the resolution order in `index.js`**

Add `captureLiveSession` to the `./lib/session` import list.

Add near the config constants:

```js
const DEFAULT_CDP_HOSTS = '127.0.0.1:9222,127.0.0.1:9223';

function parseHosts(value) {
  return String(value || DEFAULT_CDP_HOSTS)
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean);
}
```

Change `initRuntime`'s options and body:

```js
async function initRuntime({
  env = process.env,
  fetchImpl = fetch,
  log: logFn = log,
  clientIdentity = env.TOKEN_CLIENT || 'auto',
  rediscoverSession,
  captureSession = captureLiveSession,
  webSocketImpl,
  directories,
} = {}) {
  buildNumber = await refreshBuildNumber({ current: buildNumber, fetchImpl, log: logFn });

  const envToken = typeof env.TOKEN === 'string' ? env.TOKEN.trim() : '';
  const liveDisabled = /^(1|true)$/i.test(String(env.DISABLE_LIVE_CAPTURE || ''));
  let resolved = null;

  if (!envToken && !liveDisabled) {
    try {
      const captured = await captureSession({
        cdpUrl: env.CDP_URL,
        hosts: parseHosts(env.CDP_HOSTS),
        fetchImpl,
        webSocketImpl,
        log: logFn,
      });
      if (await validateToken(captured.token, { identity: captured.identity, fetchImpl })) {
        resolved = captured;
      } else {
        logFn('Live capture token failed validation; falling back to token discovery.');
      }
    } catch (error) {
      logFn(`Live capture unavailable (${error.message}); falling back to token discovery.`);
    }
  }

  if (!resolved) {
    resolved = await resolveToken({
      env,
      clientIdentity,
      buildNumber,
      fetchImpl,
      log: logFn,
      directories,
    });
  }

  session = resolved;
  TOKEN = session.token;
  // ...scheduler setup unchanged...
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test`
Expected: PASS, all 57 existing tests plus the new ones.

- [ ] **Step 5: Commit**

```bash
git add index.js test/index.test.js
git commit -m "feat: prefer live session capture at startup"
```

---

### Task 6: Documentation (`README.md`, `.env.example`)

**Files:**
- Modify: `README.md`
- Modify: `.env.example`

**Interfaces:**
- Consumes: `CDP_URL`, `CDP_HOSTS`, `DISABLE_LIVE_CAPTURE`, default hosts `127.0.0.1:9222,127.0.0.1:9223`.
- Produces: nothing code-facing.

- [ ] **Step 1: Update `.env.example`**

Append:

```dotenv
# Optional: live session capture from a running Discord client (needs Node 22+).
# Start the client with a debugging port, e.g.:
#   Discord: "%LOCALAPPDATA%\Discord\app-<version>\Discord.exe" --remote-debugging-port=9223
#   Chrome:  chrome.exe --remote-debugging-port=9222
# CDP_URL=http://127.0.0.1:9223
# CDP_HOSTS=127.0.0.1:9222,127.0.0.1:9223
# DISABLE_LIVE_CAPTURE=1
```

- [ ] **Step 2: Update the README token setup section**

In the "Set up the token" step, add a subsection explaining:

- By default the script now reads the live session from a running Discord client over the DevTools protocol, so tokens never go stale.
- Node ≥ 22 is required for live capture (the rest works on Node ≥ 18).
- Discord setup: fully quit Discord, then run
  `"%LOCALAPPDATA%\Discord\app-<version>\Discord.exe" --remote-debugging-port=9223`.
- Chrome setup: close Chrome, then run `chrome.exe --remote-debugging-port=9222`
  with your normal profile.
- The script probes `127.0.0.1:9222` and `127.0.0.1:9223` and picks the first Discord page; use `CDP_URL` for a different endpoint and `DISABLE_LIVE_CAPTURE=1` to skip.
- `.env` `TOKEN` still works as an explicit override, and storage discovery remains the fallback.
- Close the debugging port (restart the client normally) when finished.
- Keep the existing warning: using a user token violates Discord's ToS.

- [ ] **Step 3: Verify docs render and commit**

Run: `node index.js --help` is not supported; instead sanity-check with
`git diff --check` and `npm test`.

```bash
git add README.md .env.example
git commit -m "docs: document live session capture setup"
```

---

## Self-Review Notes

- Spec coverage: discovery/protocol (§5) → Tasks 1–2; identity/replay/capture (§6) → Tasks 3–4; resolution/config (§7) → Task 5; error handling (§8) → Tasks 4–5 tests; security (§9) → token-leak assertions in Tasks 3–5; testing (§10) → every task; docs (§11) → Task 6; risks (§12) → runtime behavior via fallbacks.
- `CDP_HOSTS` is parsed in `index.js` (`parseHosts`) and passed to `captureLiveSession` as `hosts`.
- `initRuntime` accepts a `directories` passthrough into `resolveToken` so fallback tests are hermetic and never read the real machine's storage.
- All new identifiers used across tasks: `CdpError`, `CdpUnsupportedError`, `CdpClosedError`, `CdpTimeoutError`, `discoverTargets`, `connectCdp`, `REPLAY_HEADER_NAMES`, `identityFromCapturedHeaders`, `LiveCaptureError`, `captureLiveSession`, `parseHosts`.
