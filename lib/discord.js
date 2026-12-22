'use strict';

/*
 * Shared Discord HTTP scheduler.
 *
 * Every request goes through one scheduler so rate limits are respected
 * globally instead of each call retrying on its own. A 401 means the token
 * was invalidated or does not match the client identity; the scheduler tries
 * exactly one rediscovery from local storage and otherwise aborts the whole
 * run with SessionInvalidatedError so callers do not keep hammering Discord.
 */

const { headersFor, API } = require('./session');

class DiscordApiError extends Error {
  constructor({
    method,
    route,
    status,
    body,
    data,
    retryAfter = null,
    global = false,
    message,
  } = {}) {
    super(message ?? `${method} ${route} -> HTTP ${status}: ${String(body).slice(0, 300)}`);
    this.name = 'DiscordApiError';
    this.method = method;
    this.route = route;
    this.status = status;
    this.body = body;
    this.data = data;
    this.retryAfter = retryAfter;
    this.global = global;
  }
}

class SessionInvalidatedError extends Error {
  constructor(message = 'Discord session was invalidated (HTTP 401). Log in again in the Discord app or browser, then rerun.') {
    super(message);
    this.name = 'SessionInvalidatedError';
    this.code = 'SESSION_INVALIDATED';
  }
}

function normalizeRoute(method, route) {
  const pathOnly = String(route).split('?')[0];
  return `${String(method).toUpperCase()} ${pathOnly.replace(/\b\d{17,20}\b/g, ':id')}`;
}

function parseJson(text) {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch (_) {
    return undefined;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createScheduler({
  getSession,
  setSession,
  rediscoverSession,
  fetchImpl = fetch,
  now = Date.now,
  sleep = defaultSleep,
  log = () => {},
  maxRetries = 6,
  baseBackoffMs = 1000,
  maxBackoffMs = 60000,
  requestTimeoutMs = 30000,
  rateLimitMarginMs = 500,
} = {}) {
  const buckets = new Map();
  const serialTails = new Map();
  const serialFinishedAt = new Map();

  let globalUntil = 0;
  let sessionEpoch = 0;
  let invalidatedError = null;
  let recoveryState = 'idle';
  let recoveryPromise = null;

  function updateBucket(routeKey, headers) {
    const remainingHeader = headers.get('x-ratelimit-remaining');
    if (remainingHeader === null) return;
    const remaining = Number(remainingHeader);
    if (remaining === 0) {
      const resetAfterHeader = headers.get('x-ratelimit-reset-after');
      const resetAfter = Number(resetAfterHeader);
      const ms = Number.isFinite(resetAfter) ? Math.ceil(resetAfter * 1000) : 0;
      buckets.set(routeKey, { remaining: 0, resetAt: now() + ms });
    } else {
      buckets.set(routeKey, { remaining, resetAt: 0 });
    }
  }

  async function waitForSlot(routeKey) {
    for (;;) {
      if (invalidatedError) throw invalidatedError;
      const t = now();
      let waitMs = 0;
      if (globalUntil > t) waitMs = Math.max(waitMs, globalUntil - t);
      const bucket = buckets.get(routeKey);
      if (bucket && bucket.remaining === 0) {
        if (bucket.resetAt > t) {
          waitMs = Math.max(waitMs, bucket.resetAt - t);
        } else {
          bucket.remaining = null;
          bucket.resetAt = 0;
        }
      }
      if (waitMs <= 0) return;
      await sleep(waitMs);
      if (invalidatedError) throw invalidatedError;
    }
  }

  async function handleUnauthorized(epochAtStart, sessionRetries) {
    if (sessionEpoch !== epochAtStart) {
      if (sessionRetries < 1) return true;
      invalidatedError = new SessionInvalidatedError();
      throw invalidatedError;
    }
    if (sessionRetries >= 1 || recoveryState === 'done') {
      invalidatedError = new SessionInvalidatedError();
      throw invalidatedError;
    }
    if (recoveryState === 'pending') {
      const recovered = await recoveryPromise;
      if (recovered) return true;
      throw invalidatedError || new SessionInvalidatedError();
    }

    recoveryState = 'pending';
    recoveryPromise = (async () => {
      let next = null;
      try {
        if (typeof rediscoverSession === 'function') {
          next = await rediscoverSession();
        }
      } catch (_) {
        next = null;
      }
      let currentToken = null;
      try {
        currentToken = getSession()?.token ?? null;
      } catch (_) {
        currentToken = null;
      }
      const success = Boolean(next && next.token && next.token !== currentToken);
      if (success) {
        setSession(next);
        sessionEpoch += 1;
        recoveryState = 'done';
        return true;
      }
      invalidatedError = new SessionInvalidatedError();
      recoveryState = 'done';
      return false;
    })();

    const recovered = await recoveryPromise;
    if (recovered) return true;
    throw invalidatedError || new SessionInvalidatedError();
  }

  function runSerial(key, spacingMs, task) {
    const previous = serialTails.get(key) || Promise.resolve();
    const next = previous.then(async () => {
      if (spacingMs > 0) {
        const last = serialFinishedAt.get(key);
        if (last !== undefined) {
          const waitMs = last + spacingMs - now();
          if (waitMs > 0) await sleep(waitMs);
        }
      }
      try {
        return await task();
      } finally {
        serialFinishedAt.set(key, now());
      }
    });
    serialTails.set(key, next.catch(() => {}));
    return next;
  }

  function request(method, route, body, options = {}) {
    const {
      headers: extraHeaders = {},
      withOrigin = true,
      serialKey,
      spacingMs = 0,
    } = options || {};
    /*
     * There is deliberately no per-request identity override. Every call must
     * use the identity that owns the session token: Discord revokes a session
     * when a token is presented as a different client type, which logs the
     * user out of the browser/desktop app.
     */
    const routeKey = normalizeRoute(method, route);
    const url = `${API}${route}`;

    async function execute() {
      let retryCount = 0;
      let sessionRetries = 0;

      const fetchAttempt = async () => {
        const controller = new AbortController();
        let timer;
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(
              `Request timed out after ${requestTimeoutMs}ms: ${method} ${route}`
            );
            error.code = 'ETIMEDOUT';
            reject(error);
            controller.abort();
          }, requestTimeoutMs);
        });
        const init = { method, headers };
        if (body !== undefined) init.body = JSON.stringify(body);
        const request = Promise.resolve().then(() =>
          fetchImpl(url, { ...init, signal: controller.signal }));
        try {
          const response = await Promise.race([request, timeout]);
          const rawText = await Promise.race([response.text(), timeout]);
          return { response, rawText };
        } finally {
          clearTimeout(timer);
        }
      };

      let headers;
      for (;;) {
        if (invalidatedError) throw invalidatedError;
        await waitForSlot(routeKey);
        if (invalidatedError) throw invalidatedError;

        const current = getSession();
        headers = headersFor(current.identity, current.token, {
          withOrigin,
          json: body !== undefined,
          extra: extraHeaders,
        });
        headers.Authorization = current.token;

        const epochAtStart = sessionEpoch;
        let response;
        let rawText;
        try {
          ({ response, rawText } = await fetchAttempt());
        } catch (error) {
          if (retryCount >= maxRetries) throw error;
          await sleep(Math.min(maxBackoffMs, baseBackoffMs * 2 ** retryCount));
          retryCount += 1;
          continue;
        }

        updateBucket(routeKey, response.headers);

        if (response.status === 401) {
          /*
           * Discord also answers 401 for an action the current session type
           * may not perform, with body {"message":"Unauthorized","code":40001}
           * (for example POST /quests/:id/heartbeat from a browser session).
           * The token itself stays valid, so this is a normal API error for
           * this one request, not a dead session: do not rediscover or abort.
           */
          const data = parseJson(rawText);
          if (data?.code === 40001) {
            throw new DiscordApiError({
              method,
              route,
              status: 401,
              body: rawText,
              data,
              message: `${method} ${route} is not allowed for this session ` +
                `(HTTP 401, code 40001): ${data.message || 'Unauthorized'}`,
            });
          }
          const recovered = await handleUnauthorized(epochAtStart, sessionRetries);
          if (recovered) {
            sessionRetries += 1;
            continue;
          }
          throw invalidatedError || new SessionInvalidatedError();
        }

        if (response.status === 429) {
          const data = parseJson(rawText);
          const isGlobal = data?.global === true ||
            data?.scope === 'global' ||
            response.headers.get('x-ratelimit-global') === 'true';
          const retryHeader = data?.retry_after ??
            response.headers.get('retry-after') ??
            response.headers.get('x-ratelimit-reset-after') ??
            1;
          let retryAfter = Number(retryHeader);
          if (!Number.isFinite(retryAfter)) retryAfter = 1;
          const waitMs = Math.max(0, Math.ceil(retryAfter * 1000)) + rateLimitMarginMs;
          log(`Rate limited (${isGlobal ? 'global' : 'route'}), waiting ${(waitMs / 1000).toFixed(1)}s...`);
          if (isGlobal) {
            globalUntil = Math.max(globalUntil, now() + waitMs);
          } else {
            buckets.set(routeKey, { remaining: 0, resetAt: now() + waitMs });
          }
          if (retryCount >= maxRetries) {
            throw new DiscordApiError({
              method,
              route,
              status: 429,
              body: rawText,
              data: data ?? rawText,
              retryAfter,
              global: isGlobal,
              message: `Too many retries for ${method} ${route} (HTTP 429)`,
            });
          }
          retryCount += 1;
          continue;
        }

        if (response.status >= 500) {
          if (retryCount >= maxRetries) {
            throw new DiscordApiError({
              method,
              route,
              status: response.status,
              body: rawText,
              data: parseJson(rawText) ?? rawText,
            });
          }
          await sleep(Math.min(maxBackoffMs, baseBackoffMs * 2 ** retryCount));
          retryCount += 1;
          continue;
        }

        if (!response.ok) {
          throw new DiscordApiError({
            method,
            route,
            status: response.status,
            body: rawText,
            data: parseJson(rawText) ?? rawText,
          });
        }

        if (!rawText) return null;
        const parsed = parseJson(rawText);
        return parsed !== undefined ? parsed : rawText;
      }
    }

    if (serialKey) {
      return runSerial(serialKey, spacingMs, execute);
    }
    return execute();
  }

  function resetRunState() {
    invalidatedError = null;
    recoveryState = 'idle';
    recoveryPromise = null;
  }

  return { request, resetRunState };
}

module.exports = {
  DiscordApiError,
  SessionInvalidatedError,
  normalizeRoute,
  createScheduler,
};
