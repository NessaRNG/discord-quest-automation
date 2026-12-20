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
    const closeQuietly = () => {
      try { socket.close(); } catch (_) { /* already closed */ }
    };
    const onOpen = () => { clearTimeout(timer); resolve(); };
    const onError = () => {
      clearTimeout(timer);
      closeQuietly();
      reject(new CdpClosedError('CDP connection failed'));
    };
    timer = setTimeout(() => {
      closeQuietly();
      reject(new CdpTimeoutError('CDP connection timed out'));
    }, timeoutMs);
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

module.exports = {
  CdpError,
  CdpUnsupportedError,
  CdpClosedError,
  CdpTimeoutError,
  DEFAULT_HOSTS,
  discoverTargets,
  connectCdp,
};
