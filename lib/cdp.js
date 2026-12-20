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
