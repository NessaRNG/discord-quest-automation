'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const session = require('../lib/session');

const tok = (p = 'A') => p.repeat(24) + '.BBBBBB.' + 'C'.repeat(27);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dqa-session-'));
const writeStorage = (dir, name, text) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
};
const winEnv = (home) => ({
  APPDATA: path.join(home, 'AppData', 'Roaming'),
  LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
});
const desktopDir = (home) =>
  path.join(home, 'AppData', 'Roaming', 'discord', 'Local Storage', 'leveldb');
const chromeDir = (home) =>
  path.join(home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data', 'Default', 'Local Storage', 'leveldb');
const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

test('extracts tokens from latin1 and utf16le buffers', () => {
  const t1 = tok('A');
  const t2 = 'mfa.' + tok('D');
  const latin = session.extractTokensFromBuffer(Buffer.from('x ' + t1 + ' y ' + t2, 'latin1'));
  assert.ok(latin.has(t1));
  assert.ok(latin.has(t2));
  const utf16 = session.extractTokensFromBuffer(Buffer.from(' ' + t1 + ' ', 'utf16le'));
  assert.ok(utf16.has(t1));
});

test('tags desktop and browser storage origins', () => {
  const home = tmp();
  fs.mkdirSync(desktopDir(home), { recursive: true });
  fs.mkdirSync(chromeDir(home), { recursive: true });
  const candidates = session.storageDirectoryCandidates({ home, env: winEnv(home) });
  assert.ok(candidates.some((c) => c.origin.kind === 'desktop' && c.origin.label === 'Discord'));
  assert.ok(candidates.some((c) => c.origin.kind === 'web' && c.origin.browser === 'Chrome'));
});

test('collectCandidateEntries keeps desktop token first and tags origins', () => {
  const home = tmp();
  const tD = tok('D');
  const tB = tok('B');
  writeStorage(desktopDir(home), 'old.log', tD);
  writeStorage(chromeDir(home), 'old.log', tB);
  const directories = session.storageDirectoryCandidates({ home, env: winEnv(home) });
  const entries = session.collectCandidateEntries({ directories });
  assert.equal(entries[0].token, tD);
  assert.equal(entries[0].origin.kind, 'desktop');
  const browser = entries.find((e) => e.token === tB);
  assert.ok(browser);
  assert.equal(browser.origin.kind, 'web');
});

test('discovery tolerates missing dirs, corrupt files, and directories named like log files', () => {
  const home = tmp();
  const badDir = path.join(home, 'bad');
  writeStorage(badDir, 'empty.log', 'hello');
  fs.mkdirSync(path.join(badDir, 'broken.log'), { recursive: true });
  const directories = [
    { dir: path.join(home, 'missing'), origin: { kind: 'desktop', label: 'Discord' } },
    { dir: badDir, origin: { kind: 'desktop', label: 'Discord' } },
  ];
  let entries;
  assert.doesNotThrow(() => { entries = session.collectCandidateEntries({ directories }); });
  assert.deepEqual(entries, []);
});

test('desktop/web/android identities produce coherent headers', () => {
  const build = 555555;
  const token = tok();
  const desktop = session.createDesktopIdentity({ kind: 'desktop', label: 'Discord' }, build);
  const dh = session.headersFor(desktop, token, { json: true });
  const dp = JSON.parse(Buffer.from(dh['x-super-properties'], 'base64').toString('utf8'));
  assert.equal(dp.browser_user_agent, dh['User-Agent']);
  assert.equal(dp.client_build_number, build);
  assert.equal(dh.origin, 'https://discord.com');
  assert.equal(dh.referer, 'https://discord.com/quests');
  assert.equal(dh['content-type'], 'application/json');

  const web = session.createWebIdentity({ kind: 'web', browser: 'Firefox', label: 'Firefox' }, build);
  const wh = session.headersFor(web, token, {});
  assert.match(wh['User-Agent'], /Firefox\/141\.0/);
  assert.equal(wh['sec-ch-ua'], undefined);
  assert.equal(wh['sec-ch-ua-platform'], undefined);
  const wp = JSON.parse(Buffer.from(wh['x-super-properties'], 'base64').toString('utf8'));
  assert.equal(wp.browser, 'Firefox');
  assert.equal(wp.browser_user_agent, wh['User-Agent']);

  const android = session.createAndroidIdentity(build);
  const ah = session.headersFor(android, token, { withOrigin: true });
  assert.equal(ah['User-Agent'], 'Discord-Android/316011;RNA');
  assert.equal(ah.origin, undefined);
  assert.equal(ah['sec-ch-ua'], undefined);
  const ap = JSON.parse(Buffer.from(ah['x-super-properties'], 'base64').toString('utf8'));
  assert.equal(ap.os, 'Android');
});

test('validateToken uses the supplied identity headers without origin', async () => {
  const token = tok();
  const identity = session.createWebIdentity({ kind: 'web', browser: 'Edge', label: 'Edge' }, 555555);
  let captured;
  const fetchImpl = async (url, init) => {
    captured = { url, headers: init.headers };
    return new Response('{}', { status: 200 });
  };
  const ok = await session.validateToken(token, { identity, fetchImpl });
  assert.equal(ok, true);
  assert.equal(captured.url, 'https://discord.com/api/v9/users/@me');
  assert.match(captured.headers['User-Agent'], /Edg\/138/);
  assert.equal(captured.headers.origin, undefined);
  assert.equal(captured.headers.referer, undefined);

  const no = await session.validateToken(token, {
    identity,
    fetchImpl: async () => new Response('{}', { status: 401 }),
  });
  assert.equal(no, false);
});

test('resolveToken trims env token and honors clientIdentity', async () => {
  const token = tok();
  let auth;
  let count = 0;
  const fetchImpl = async (url, init) => {
    count++;
    auth = init.headers.Authorization;
    return new Response('{}', { status: 200 });
  };
  const res = await session.resolveToken({
    env: { TOKEN: '  ' + token + '  ' },
    clientIdentity: 'web',
    buildNumber: 555555,
    fetchImpl,
    log: () => {},
    sleep: async () => {},
  });
  assert.equal(res.identity.kind, 'web');
  assert.equal(res.source, 'environment');
  assert.equal(auth, token);
  assert.equal(count, 1);
});

test('resolveToken with env token auto uses the web identity without probing desktop', async () => {
  const uas = [];
  const fetchImpl = async (url, init) => {
    uas.push(init.headers['User-Agent']);
    return new Response('{}', { status: 200 });
  };
  const res = await session.resolveToken({
    env: { TOKEN: tok() },
    buildNumber: 555555,
    fetchImpl,
    log: () => {},
    sleep: async () => {},
  });
  assert.equal(res.identity.kind, 'web');
  assert.equal(res.source, 'environment');
  assert.equal(uas.length, 1);
  assert.doesNotMatch(uas[0], /Electron/);
});

test('resolveToken hints TOKEN_CLIENT when the env token fails validation', async () => {
  const token = tok('H');
  const logs = [];
  const fetchImpl = async (url) => {
    if (String(url).includes('/users/@me')) return new Response('{}', { status: 401 });
    throw new Error(`unexpected request ${url}`);
  };
  await assert.rejects(
    () => session.resolveToken({
      env: { TOKEN: token },
      directories: [],
      buildNumber: 555555,
      fetchImpl,
      log: (line) => logs.push(String(line)),
      sleep: async () => {},
    }),
    /No valid Discord token found/
  );
  assert.ok(logs.some((line) => line.includes('TOKEN_CLIENT=desktop')));
  assert.ok(!logs.join('\n').includes(token));
});

test('resolveToken falls back to storage and prefers desktop origin', async () => {
  const home = tmp();
  const tD = tok('D');
  const tB = tok('B');
  const tE = tok('E');
  writeStorage(desktopDir(home), 'old.log', tD);
  writeStorage(chromeDir(home), 'old.log', tB);
  const directories = session.storageDirectoryCandidates({ home, env: winEnv(home) });
  const fetchImpl = async (url, init) => {
    const auth = init.headers.Authorization;
    const ua = init.headers['User-Agent'];
    const ok = (auth === tD && ua.includes('Electron')) || (auth === tB && ua.includes('Chrome'));
    return new Response('{}', { status: ok ? 200 : 401 });
  };
  const res = await session.resolveToken({
    env: { TOKEN: tE },
    directories,
    buildNumber: 555555,
    fetchImpl,
    log: () => {},
    sleep: async () => {},
    delayMs: 0,
  });
  assert.equal(res.token, tD);
  assert.equal(res.source, 'local storage discovery');
  assert.equal(res.origin.kind, 'desktop');
  assert.equal(res.identity.kind, 'desktop');
});

test('resolveToken error and logs never contain the token', async () => {
  const token = tok('Z');
  const logs = [];
  const directories = [
    { dir: path.join(tmp(), 'none'), origin: { kind: 'desktop', label: 'Discord' } },
  ];
  await assert.rejects(
    () => session.resolveToken({
      env: { TOKEN: token },
      directories,
      buildNumber: 555555,
      fetchImpl: async () => new Response('{}', { status: 401 }),
      log: (...args) => logs.push(args.join(' ')),
      sleep: async () => {},
      delayMs: 0,
    }),
    (err) => {
      assert.match(err.message, /No valid Discord token found/);
      assert.ok(!err.message.includes(token));
      assert.ok(!logs.join('\n').includes(token));
      return true;
    }
  );
});

test('describeAccount formats username and hides token', async () => {
  const token = tok();
  let fetched;
  const res = await session.describeAccount(token, {
    identity: session.createDesktopIdentity({ kind: 'desktop', label: 'Discord' }, 555555),
    fetchImpl: async (url, init) => {
      fetched = init.headers.Authorization;
      return jsonResponse({ username: 'tester', id: '123456789' });
    },
  });
  assert.equal(res, 'tester (id ending ...6789)');
  assert.equal(fetched, token);
  assert.ok(!res.includes(token));
});

test('findStoredSession returns null when no candidate validates', async () => {
  const home = tmp();
  writeStorage(desktopDir(home), 'old.log', tok('D'));
  const directories = session.storageDirectoryCandidates({ home, env: winEnv(home) });
  const res = await session.findStoredSession({
    directories,
    buildNumber: 555555,
    fetchImpl: async () => new Response('{}', { status: 401 }),
    sleep: async () => {},
    delayMs: 0,
  });
  assert.equal(res, null);
});

test('refreshBuildNumber parses build from script asset and falls back on errors', async () => {
  const fetchImpl = async (url) => {
    if (String(url) === 'https://discord.com/app') {
      return new Response('<script src="/assets/web.abcdef12.js"></script>', { status: 200 });
    }
    return new Response('var x = { buildNumber:"612123" };', { status: 200 });
  };
  const build = await session.refreshBuildNumber({ current: 1, fetchImpl, log: () => {} });
  assert.equal(build, 612123);
  const fallback = await session.refreshBuildNumber({
    current: 42,
    fetchImpl: async () => { throw new Error('network down'); },
    log: () => {},
  });
  assert.equal(fallback, 42);
});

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

test('headersFor sends a single User-Agent for captured identities', () => {
  const token = tok();
  const userAgent = 'discord/1.0.9275 Electron/39.0.0';
  const identity = session.identityFromCapturedHeaders({
    'user-agent': userAgent,
    'x-super-properties': Buffer.from('{}').toString('base64'),
  });
  const headers = session.headersFor(identity, token, {});
  assert.equal(new Headers(headers).get('user-agent'), userAgent);
});

function fakeCdp({ requests, extraInfo = [] }) {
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

test('captureLiveSession merges ExtraInfo that arrives after the request', async () => {
  const handlers = new Map();
  const connection = {
    async send(method) {
      if (method === 'Page.reload') {
        setImmediate(() => {
          handlers.get('Network.requestWillBeSent')?.({
            requestId: '9',
            request: {
              method: 'GET', url: 'https://discord.com/api/v9/users/@me',
              headers: { 'User-Agent': 'discord/1.0.9275 Electron/39.0.0', authorization: 'live-token' },
            },
          });
          setImmediate(() => {
            handlers.get('Network.requestWillBeSentExtraInfo')?.({
              requestId: '9', headers: { 'X-Discord-Locale': 'id-ID' },
            });
          });
        });
      }
      return {};
    },
    on(event, handler) { handlers.set(event, handler); },
    off(event) { handlers.delete(event); },
    close() {},
  };
  const captured = await session.captureLiveSession({
    discover: async () => [{ id: 'p', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/p' }],
    connect: async () => connection,
    timeoutMs: 1000,
  });
  assert.equal(captured.identity.replayHeaders['x-discord-locale'], 'id-ID');
  assert.equal(captured.token, 'live-token');
});

test('captureLiveSession reports a missing WebSocket implementation as a clear error', async () => {
  await assert.rejects(
    session.captureLiveSession({
      discover: async () => [{ id: 'p', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/p' }],
      connect: (...args) => require('../lib/cdp').connectCdp(...args),
      webSocketImpl: null,
    }),
    (error) => error.name === 'CdpUnsupportedError'
  );
});
