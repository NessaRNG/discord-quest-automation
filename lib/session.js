'use strict';

/*
 * Session discovery and client identity.
 *
 * Discord binds a user token to the client that created the session. A token
 * copied from a browser login must be sent with browser client properties,
 * and a token from the desktop app with Electron properties. Sending the
 * wrong identity makes Discord answer 401 and can invalidate the session.
 * Everything here keeps that mapping coherent.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { discoverTargets, connectCdp } = require('./cdp');

const API = 'https://discord.com/api/v9';
const CLIENT_VERSION = '1.0.9236';
const ELECTRON_VERSION = '37.6.0';
const CHROME_VERSION = '138.0.0.0';
const FIREFOX_VERSION = '141.0';
const DEFAULT_BUILD_NUMBER = 539951;

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) discord/1.0.9236 Chrome/138.0.7204.251 ' +
  'Electron/37.6.0 Safari/537.36';
const ANDROID_UA = 'Discord-Android/316011;RNA';

const TOKEN_PATTERN =
  /(?:^|[^A-Za-z0-9_-])((?:mfa\.)?[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,})(?:[^A-Za-z0-9_-]|$)/g;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function platformInfo() {
  if (process.platform === 'darwin') {
    return {
      os: 'Mac OS X', osVersion: '15.0', osSdkVersion: '15',
      uaPlatform: 'Macintosh; Intel Mac OS X 10_15_7',
      secPlatform: '"macOS"', webOsVersion: '15.0',
    };
  }
  if (process.platform === 'linux') {
    return {
      os: 'Linux', osVersion: '6.8.0', osSdkVersion: '6',
      uaPlatform: 'X11; Linux x86_64',
      secPlatform: '"Linux"', webOsVersion: '6.8.0',
    };
  }
  return {
    os: 'Windows', osVersion: '10.0.19045', osSdkVersion: '19045',
    uaPlatform: 'Windows NT 10.0; Win64; x64',
    secPlatform: '"Windows"', webOsVersion: '10',
  };
}

/* --------------------- token extraction / discovery --------------------- */

function extractTokensFromBuffer(buffer) {
  const found = new Set();
  for (const encoding of ['latin1', 'utf16le']) {
    const text = buffer.toString(encoding);
    TOKEN_PATTERN.lastIndex = 0;
    let match;
    while ((match = TOKEN_PATTERN.exec(text)) !== null) found.add(match[1]);
  }
  return found;
}

function expandProfiles(root) {
  const result = [root];
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && /^(Default|Profile|Guest Profile)/.test(entry.name)) {
        result.push(path.join(root, entry.name));
      }
    }
  } catch (_) { /* directory unavailable on this platform */ }
  return result;
}

function storageDirectoryCandidates({ home = os.homedir(), env = process.env } = {}) {
  const appdata = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localappdata = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const macSupport = path.join(home, 'Library', 'Application Support');
  const dirs = [];

  const discordRoots = [
    [path.join(appdata, 'discord'), 'Discord'],
    [path.join(appdata, 'discordptb'), 'Discord PTB'],
    [path.join(appdata, 'discordcanary'), 'Discord Canary'],
    [path.join(macSupport, 'discord'), 'Discord'],
    [path.join(macSupport, 'discordptb'), 'Discord PTB'],
    [path.join(macSupport, 'discordCanary'), 'Discord Canary'],
    [path.join(home, '.config', 'discord'), 'Discord'],
    [path.join(home, '.config', 'discordptb'), 'Discord PTB'],
    [path.join(home, '.config', 'discordcanary'), 'Discord Canary'],
  ];
  for (const [root, label] of discordRoots) {
    dirs.push({
      dir: path.join(root, 'Local Storage', 'leveldb'),
      origin: { kind: 'desktop', label },
    });
  }

  const browserRoots = [
    [path.join(localappdata, 'Google', 'Chrome', 'User Data'), 'Chrome', 'Google Chrome'],
    [path.join(localappdata, 'Microsoft', 'Edge', 'User Data'), 'Edge', 'Microsoft Edge'],
    [path.join(localappdata, 'BraveSoftware', 'Brave-Browser', 'User Data'), 'Brave', 'Brave'],
    [path.join(macSupport, 'Google', 'Chrome'), 'Chrome', 'Google Chrome'],
    [path.join(macSupport, 'Microsoft', 'Edge'), 'Edge', 'Microsoft Edge'],
    [path.join(macSupport, 'BraveSoftware', 'Brave-Browser'), 'Brave', 'Brave'],
    [path.join(home, '.config', 'google-chrome'), 'Chrome', 'Google Chrome'],
    [path.join(home, '.config', 'chromium'), 'Chrome', 'Chromium'],
    [path.join(home, '.config', 'microsoft-edge'), 'Edge', 'Microsoft Edge'],
    [path.join(home, '.config', 'BraveSoftware', 'Brave-Browser'), 'Brave', 'Brave'],
  ];
  for (const [root, browser, familyLabel] of browserRoots) {
    for (const profile of expandProfiles(root)) {
      const profileName = profile === root ? 'default profile' : path.basename(profile);
      dirs.push({
        dir: path.join(profile, 'Local Storage', 'leveldb'),
        origin: { kind: 'web', browser, label: `${familyLabel} (${profileName})` },
      });
    }
  }

  const firefoxRoots = [
    path.join(appdata, 'Mozilla', 'Firefox', 'Profiles'),
    path.join(macSupport, 'Firefox', 'Profiles'),
    path.join(home, '.mozilla', 'firefox'),
  ];
  for (const root of firefoxRoots) {
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const profile = path.join(root, entry.name);
        const origin = { kind: 'web', browser: 'Firefox', label: `Firefox (${entry.name})` };
        dirs.push({ dir: profile, origin });
        dirs.push({ dir: path.join(profile, 'storage', 'default'), origin });
      }
    } catch (_) { /* no Firefox profile directory */ }
  }
  return dirs;
}

function scanDirectoryForTokens(directory, collected, depth = 0) {
  if (depth > 2 || !directory) return;
  let entries;
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
  catch (_) { return; }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (depth < 2 && /^(storage|default|https\+\+\+[^\\/]+|ls|leveldb)$/.test(entry.name)) {
        scanDirectoryForTokens(full, collected, depth + 1);
      }
      continue;
    }
    if (!/\.(log|ldb|sqlite|sqlite3)$/.test(entry.name)) continue;
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile() || stat.size > 32 * 1024 * 1024) continue;
      for (const token of extractTokensFromBuffer(fs.readFileSync(full))) {
        collected.add(token);
      }
    } catch (_) { /* unreadable file: skip */ }
  }
}

function collectCandidateEntries({ directories = storageDirectoryCandidates() } = {}) {
  const candidates = new Map();
  for (const candidate of directories) {
    const found = new Set();
    scanDirectoryForTokens(candidate.dir, found);
    for (const token of found) {
      if (token && !candidates.has(token)) candidates.set(token, candidate.origin);
    }
    if (candidates.size >= 40) break;
  }
  return [...candidates.entries()].slice(0, 40).map(([token, origin]) => ({ token, origin }));
}

function collectCandidateTokens(options = {}) {
  return collectCandidateEntries(options).map((entry) => entry.token);
}

/* ---------------------------- client identities ---------------------------- */

function desktopProperties(buildNumber) {
  return {
    os: 'Windows', browser: 'Discord Client', release_channel: 'stable',
    client_version: CLIENT_VERSION, os_version: '10.0.19045',
    os_arch: 'x64', app_arch: 'x64', system_locale: 'en-US',
    has_client_mods: false, client_launch_id: randomUUID(),
    browser_user_agent: DESKTOP_UA, browser_version: ELECTRON_VERSION,
    os_sdk_version: '19045', native_build_number: 81687,
    client_build_number: buildNumber, client_event_source: null,
    launch_signature: randomUUID(),
    client_heartbeat_session_id: randomUUID(), client_app_state: 'focused',
  };
}

function androidProperties() {
  return {
    os: 'Android', browser: 'Discord Android', device: 'b0q', system_locale: 'en-US',
    has_client_mods: false, client_version: '316.11 - rn',
    release_channel: 'googleRelease', device_vendor_id: randomUUID(),
    design_id: 2, browser_user_agent: '', browser_version: '', os_version: '28',
    client_build_number: 5169, client_event_source: null,
    client_launch_id: randomUUID(), launch_signature: '1771754995045142953',
    client_app_state: 'active', client_heartbeat_session_id: randomUUID(),
  };
}

function createDesktopIdentity(origin, buildNumber = DEFAULT_BUILD_NUMBER) {
  return {
    kind: 'desktop',
    label: origin?.label || 'Discord Desktop',
    userAgent: DESKTOP_UA,
    properties: desktopProperties(buildNumber),
    buildNumber,
  };
}

function createWebIdentity(origin, buildNumber = DEFAULT_BUILD_NUMBER) {
  const browser = origin?.browser || 'Chrome';
  const p = platformInfo();
  const isFirefox = browser === 'Firefox';
  const isEdge = browser === 'Edge';
  let userAgent;
  let browserVersion;
  if (isFirefox) {
    userAgent = `Mozilla/5.0 (${p.uaPlatform}; rv:${FIREFOX_VERSION}) Gecko/20100101 Firefox/${FIREFOX_VERSION}`;
    browserVersion = FIREFOX_VERSION;
  } else if (isEdge) {
    browserVersion = CHROME_VERSION;
    userAgent = `Mozilla/5.0 (${p.uaPlatform}) AppleWebKit/537.36 (KHTML, like Gecko) ` +
      `Chrome/${browserVersion} Safari/537.36 Edg/${browserVersion}`;
  } else {
    browserVersion = CHROME_VERSION;
    userAgent = `Mozilla/5.0 (${p.uaPlatform}) AppleWebKit/537.36 (KHTML, like Gecko) ` +
      `Chrome/${browserVersion} Safari/537.36`;
  }
  const properties = {
    os: p.os,
    browser: isFirefox ? 'Firefox' : (isEdge ? 'Edge' : 'Chrome'),
    device: '',
    system_locale: 'en-US',
    browser_user_agent: userAgent,
    browser_version: browserVersion,
    os_version: p.webOsVersion,
    referrer: '',
    referring_domain: '',
    search_engine: '',
    referrer_current: '',
    referring_domain_current: '',
    release_channel: 'stable',
    client_build_number: buildNumber,
    client_event_source: null,
  };
  return {
    kind: 'web',
    label: origin?.label || 'Browser',
    userAgent,
    properties,
    buildNumber,
  };
}

/*
 * Android properties are kept only for reference. Never send a real session
 * token with them unless that token was created by the Android app: a
 * mismatched client type makes Discord revoke the whole session.
 */
function createAndroidIdentity(buildNumber = DEFAULT_BUILD_NUMBER) {
  return {
    kind: 'android',
    label: 'Discord Android',
    userAgent: ANDROID_UA,
    properties: androidProperties(),
    buildNumber,
  };
}

function createIdentity(origin = { kind: 'desktop', label: 'Discord Desktop' }, buildNumber = DEFAULT_BUILD_NUMBER) {
  if (origin?.kind === 'web') return createWebIdentity(origin, buildNumber);
  if (origin?.kind === 'android') return createAndroidIdentity(buildNumber);
  return createDesktopIdentity(origin, buildNumber);
}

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

function headersFor(identity, token, { withOrigin = true, json = false, extra = {} } = {}) {
  const replay = identity.kind === 'android' ? {} : { ...(identity.replayHeaders || {}) };
  const headers = { ...replay };
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'user-agent') delete headers[key];
  }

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

/* ----------------------- validation / resolution ----------------------- */

async function fetchWithTimeout(url, init, timeoutMs, fetchImpl) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Request timed out');
      error.code = 'ETIMEDOUT';
      reject(error);
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      fetchImpl(url, { ...init, signal: controller.signal }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function validateToken(candidate, {
  identity, fetchImpl = fetch, timeoutMs = 15000, retries = 1, sleep: sleepFn = sleep,
} = {}) {
  if (!candidate) return false;
  const id = identity || createDesktopIdentity({ kind: 'desktop', label: 'Discord Desktop' }, DEFAULT_BUILD_NUMBER);
  const headers = headersFor(id, candidate, { withOrigin: false });
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetchWithTimeout(
        `${API}/users/@me`, { headers }, timeoutMs, fetchImpl
      );
      if (response.status === 200) return true;
      if (response.status === 429 && attempt < retries) {
        const data = await response.json().catch(() => ({}));
        const retryAfter = Number(data?.retry_after);
        await sleepFn(Math.min(15000, Math.ceil((Number.isFinite(retryAfter) ? retryAfter : 1) * 1000) + 250));
        continue;
      }
      return false;
    } catch (_) {
      if (attempt >= retries) return false;
      await sleepFn(250);
    }
  }
  return false;
}

async function describeAccount(token, {
  identity, fetchImpl = fetch, timeoutMs = 12000,
} = {}) {
  try {
    const id = identity || createDesktopIdentity({ kind: 'desktop', label: 'Discord Desktop' }, DEFAULT_BUILD_NUMBER);
    const response = await fetchWithTimeout(
      `${API}/users/@me`, { headers: headersFor(id, token, { withOrigin: false }) }, timeoutMs, fetchImpl
    );
    if (!response.ok) return 'unknown account';
    const user = await response.json();
    return `${user.username} (id ending ...${String(user.id).slice(-4)})`;
  } catch (_) {
    return 'unknown account';
  }
}

async function findStoredSession({
  buildNumber = DEFAULT_BUILD_NUMBER, fetchImpl = fetch, delayMs = 0,
  log = () => {}, sleep: sleepFn = sleep, directories,
} = {}) {
  const entries = collectCandidateEntries(directories ? { directories } : undefined);
  let validated = 0;
  for (const entry of entries) {
    const identity = createIdentity(entry.origin, buildNumber);
    if (await validateToken(entry.token, { identity, fetchImpl, sleep: sleepFn })) {
      return { token: entry.token, origin: entry.origin, identity };
    }
    validated++;
    if (delayMs > 0 && validated < entries.length) await sleepFn(delayMs);
  }
  return null;
}

async function resolveToken({
  env = process.env, clientIdentity = 'auto', buildNumber = DEFAULT_BUILD_NUMBER,
  fetchImpl = fetch, log = () => {}, delayMs = 120, sleep: sleepFn = sleep, directories,
} = {}) {
  const envToken = typeof env.TOKEN === 'string' ? env.TOKEN.trim() : '';
  /*
   * A token may only be sent with the client identity that created it. A
   * request with a foreign identity (desktop UA on a browser token, Android
   * UA on a web token) makes Discord revoke the whole session, logging the
   * real client out. So never probe another identity: use the declared one
   * and stop if it does not validate.
   */
  const requestedKind = clientIdentity === 'desktop' ? 'desktop' : 'web';
  if (envToken) {
    const origin = requestedKind === 'desktop'
      ? { kind: 'desktop', label: 'Discord Desktop (env token)' }
      : { kind: 'web', browser: 'Chrome', label: 'Browser (env token)' };
    const identity = createIdentity(origin, buildNumber);
    if (await validateToken(envToken, { identity, fetchImpl, sleep: sleepFn })) {
      return { token: envToken, source: 'environment', origin, identity };
    }
    log('TOKEN from environment failed validation; trying local storage discovery.');
    if (requestedKind !== 'desktop') {
      log('If this token was copied from the Discord desktop app, set TOKEN_CLIENT=desktop.');
    }
  }
  const found = await findStoredSession({
    buildNumber, fetchImpl, delayMs, log, sleep: sleepFn, directories,
  });
  if (found) return { ...found, source: 'local storage discovery' };
  throw new Error('No valid Discord token found. Set TOKEN or place it in .env.');
}

async function discoverToken(options = {}) {
  const found = await findStoredSession(options);
  return found ? found.token : null;
}

/* ------------------------- live client capture ------------------------- */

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
      const graceMs = 250;
      let timer;
      let graceTimer;
      let matched = null;
      const finish = () => {
        clearTimeout(timer);
        clearTimeout(graceTimer);
        connection.off('Network.requestWillBeSent', onRequest);
        connection.off('Network.requestWillBeSentExtraInfo', onExtraInfo);
      };
      const settle = () => {
        const merged = { ...(extraInfo.get(matched.requestId) || {}), ...matched.headers };
        finish();
        resolve(merged);
      };
      const onExtraInfo = (params) => {
        extraInfo.set(params.requestId, normalizeHeaderObject(params.headers));
        if (matched && matched.requestId === params.requestId) settle();
      };
      const onRequest = (params) => {
        if (matched) return;
        const request = params?.request;
        if (!request || request.method === 'OPTIONS') return;
        if (!String(request.url).startsWith(`${API}/`)) return;
        const requestHeaders = normalizeHeaderObject(request.headers);
        if (!requestHeaders.authorization) return;
        matched = { requestId: params.requestId, headers: requestHeaders };
        graceTimer = setTimeout(settle, graceMs);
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

/* --------------------------- build number --------------------------- */

async function refreshBuildNumber({
  current = DEFAULT_BUILD_NUMBER, fetchImpl = fetch, timeoutMs = 10000, log = () => {},
} = {}) {
  const fetchText = async (url, ms) => {
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('Request timed out');
        error.code = 'ETIMEDOUT';
        reject(error);
        controller.abort();
      }, ms);
    });
    try {
      const response = await Promise.race([
        fetchImpl(url, { headers: { 'User-Agent': DESKTOP_UA }, signal: controller.signal }),
        timeout,
      ]);
      if (!response.ok) return '';
      return await response.text();
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const html = await fetchText('https://discord.com/app', timeoutMs);
    if (!html) {
      log(`Could not refresh build number; using ${current}`);
      return current;
    }
    const scripts = [...html.matchAll(/\/assets\/web\.([a-f0-9]+)\.js/g)].slice(0, 4);
    for (const match of scripts) {
      const js = await fetchText(`https://discord.com/assets/web.${match[1]}.js`, timeoutMs * 2);
      if (!js) continue;
      const found = js.match(/buildNumber["\s:]+["\s]*(\d{5,7})/);
      if (found) {
        const build = parseInt(found[1], 10);
        log(`Discord build: ${build}`);
        return build;
      }
    }
  } catch (_) { /* keep the known build */ }
  log(`Could not refresh build number; using ${current}`);
  return current;
}

module.exports = {
  API,
  DESKTOP_UA,
  ANDROID_UA,
  TOKEN_PATTERN,
  sleep,
  platformInfo,
  extractTokensFromBuffer,
  storageDirectoryCandidates,
  collectCandidateEntries,
  collectCandidateTokens,
  createDesktopIdentity,
  createWebIdentity,
  createAndroidIdentity,
  createIdentity,
  REPLAY_HEADER_NAMES,
  identityFromCapturedHeaders,
  headersFor,
  validateToken,
  describeAccount,
  findStoredSession,
  resolveToken,
  discoverToken,
  LiveCaptureError,
  captureLiveSession,
  refreshBuildNumber,
};
