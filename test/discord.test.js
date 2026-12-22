'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createScheduler, DiscordApiError, SessionInvalidatedError, normalizeRoute,
} = require('../lib/discord');
const { createDesktopIdentity, createWebIdentity } = require('../lib/session');

const identity = createDesktopIdentity({ kind: 'desktop', label: 'Discord' }, 555555);
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
const tick = () => new Promise((resolve) => setImmediate(resolve));

function autoClock() {
  let t = 0;
  const sleeps = [];
  return {
    now: () => t,
    sleeps,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
  };
}

function manualClock() {
  let t = 0;
  const pending = [];
  const sleeps = [];
  return {
    now: () => t,
    sleeps,
    sleep: (ms) => {
      sleeps.push(ms);
      return new Promise((resolve) => pending.push({ ms, resolve }));
    },
    flushAll: () => {
      const batch = pending.splice(0);
      const max = Math.max(0, ...batch.map((p) => p.ms));
      t += max;
      batch.forEach((p) => p.resolve());
    },
    advance: (ms) => { t += ms; },
  };
}

function sessionFixture(token = 'old') {
  const state = { current: { token, identity } };
  const calls = { setSession: 0 };
  return {
    calls,
    get token() { return state.current.token; },
    getSession: () => state.current,
    setSession: (next) => {
      calls.setSession++;
      state.current = { ...state.current, ...next };
    },
  };
}

test('normalizeRoute replaces snowflakes and strips query', () => {
  assert.equal(
    normalizeRoute('post', '/quests/123456789012345678/enroll?x=1'),
    'POST /quests/:id/enroll'
  );
});

test('request ignores a foreign identity override and keeps the session identity', async () => {
  const sess = sessionFixture('tok');
  const seen = [];
  const sched = createScheduler({
    getSession: sess.getSession,
    setSession: sess.setSession,
    fetchImpl: async (url, init) => {
      seen.push(init.headers['User-Agent']);
      return json({ ok: true });
    },
    log: () => {},
  });
  const foreign = createWebIdentity({ kind: 'web', browser: 'Chrome', label: 'Chrome' }, 111111);
  await sched.request('GET', '/quests/@me', undefined, { identity: foreign });
  assert.deepEqual(seen, [identity.userAgent]);
});

test('global 429 pauses all concurrent callers until retry_after', async () => {
  const clock = manualClock();
  const sess = sessionFixture('tok');
  const calls = [];
  const logs = [];
  const sched = createScheduler({
    ...sess,
    now: clock.now,
    sleep: clock.sleep,
    log: (...args) => logs.push(args.join(' ')),
    fetchImpl: async (url) => {
      calls.push({ url: String(url), at: clock.now() });
      if (calls.length === 1) {
        return json({ message: 'rate limited', retry_after: 2, global: true }, 429);
      }
      return json({ ok: true });
    },
  });
  const pA = sched.request('GET', '/a');
  await tick(); await tick();
  const pB = sched.request('GET', '/b');
  await tick(); await tick();

  assert.equal(calls.length, 1);
  assert.ok(logs.some((line) => line.includes('Rate limited (global), waiting 2.5s...')));

  clock.flushAll();
  await tick(); await tick();
  const [ra, rb] = await Promise.all([pA, pB]);
  assert.deepEqual(ra, { ok: true });
  assert.deepEqual(rb, { ok: true });
  assert.equal(calls.length, 3);
  assert.ok(calls[1].at >= 2500);
  assert.ok(calls[2].at >= 2500);
});

test('route 429 waits retry_after with margin and retries', async () => {
  const clock = autoClock();
  const calls = [];
  const logs = [];
  const sched = createScheduler({
    ...sessionFixture('tok'),
    now: clock.now,
    sleep: clock.sleep,
    log: (...args) => logs.push(args.join(' ')),
    fetchImpl: async () => {
      calls.push(clock.now());
      if (calls.length === 1) return json({ retry_after: 1.5, global: false }, 429);
      return json({ ok: true });
    },
  });
  const res = await sched.request('POST', '/x', { a: 1 });
  assert.deepEqual(res, { ok: true });
  assert.equal(calls.length, 2);
  assert.ok(logs.some((line) => line.includes('Rate limited (route), waiting 2.0s...')));
  assert.ok(clock.sleeps.includes(2000));
  assert.equal(calls[1], 2000);
});

test('exhausted bucket holds next request until reset', async () => {
  const clock = autoClock();
  const calls = [];
  const sched = createScheduler({
    ...sessionFixture('tok'),
    now: clock.now,
    sleep: clock.sleep,
    fetchImpl: async () => {
      calls.push(clock.now());
      if (calls.length === 1) {
        return json({}, 200, {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset-after': '3',
        });
      }
      return json({ ok: true });
    },
  });
  await sched.request('GET', '/quests/123456789012345678');
  await sched.request('GET', '/quests/987654321098765432');
  assert.equal(calls.length, 2);
  assert.ok(calls[1] >= 3000);
  assert.ok(clock.sleeps.includes(3000));
});

test('5xx retries with exponential backoff up to maxRetries', async () => {
  const clock = autoClock();
  let fetches = 0;
  const sched = createScheduler({
    ...sessionFixture('tok'),
    now: clock.now,
    sleep: clock.sleep,
    maxRetries: 2,
    baseBackoffMs: 100,
    fetchImpl: async () => {
      fetches++;
      return new Response('boom', { status: 500 });
    },
  });
  await assert.rejects(
    sched.request('POST', '/x', { a: 1 }),
    (err) => err instanceof DiscordApiError &&
      err.status === 500 &&
      err.message.includes('HTTP 500: boom')
  );
  assert.equal(fetches, 3);
  assert.deepEqual(clock.sleeps, [100, 200]);
});

test('empty and non-JSON responses', async () => {
  const clock = autoClock();
  const responses = [
    new Response(null, { status: 204 }),
    new Response('plain', { status: 200 }),
    new Response('not json', { status: 400 }),
  ];
  const sched = createScheduler({
    ...sessionFixture('tok'),
    now: clock.now,
    sleep: clock.sleep,
    fetchImpl: async () => responses.shift(),
  });
  assert.equal(await sched.request('DELETE', '/oauth2/tokens/1'), null);
  assert.equal(await sched.request('GET', '/plain'), 'plain');
  await assert.rejects(
    sched.request('GET', '/bad'),
    (err) => err instanceof DiscordApiError &&
      err.data === 'not json' &&
      err.message.includes('HTTP 400: not json')
  );
});

test('hanging response times out and fails', async () => {
  const clock = autoClock();
  let fetches = 0;
  const sched = createScheduler({
    ...sessionFixture('tok'),
    now: clock.now,
    sleep: clock.sleep,
    requestTimeoutMs: 10,
    maxRetries: 1,
    baseBackoffMs: 0,
    fetchImpl: (url, init) => {
      fetches++;
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    },
  });
  await assert.rejects(sched.request('GET', '/slow'), /Request timed out after 10ms/);
  assert.equal(fetches, 2);
});

test('hanging response body times out and is retried', async () => {
  const clock = autoClock();
  let fetches = 0;
  const sched = createScheduler({
    ...sessionFixture('tok'),
    now: clock.now,
    sleep: clock.sleep,
    requestTimeoutMs: 10,
    maxRetries: 1,
    baseBackoffMs: 0,
    fetchImpl: () => {
      fetches++;
      return {
        status: 200,
        ok: true,
        headers: new Headers(),
        text: () => new Promise(() => {}),
      };
    },
  });
  await assert.rejects(sched.request('GET', '/slow-body'), /Request timed out after 10ms/);
  assert.equal(fetches, 2);
});

test('rejecting response body is retried with backoff', async () => {
  const clock = autoClock();
  let fetches = 0;
  const sched = createScheduler({
    ...sessionFixture('tok'),
    now: clock.now,
    sleep: clock.sleep,
    maxRetries: 1,
    baseBackoffMs: 100,
    fetchImpl: async () => {
      fetches++;
      if (fetches === 1) {
        return {
          status: 200,
          ok: true,
          headers: new Headers(),
          text: () => Promise.reject(new TypeError('terminated')),
        };
      }
      return json({ ok: true });
    },
  });
  const res = await sched.request('GET', '/flaky-body');
  assert.deepEqual(res, { ok: true });
  assert.equal(fetches, 2);
  assert.deepEqual(clock.sleeps, [100]);
});

test('resetRunState allows rediscovery again on a later run', async () => {
  const clock = autoClock();
  const sess = sessionFixture('old');
  let rediscoverCalls = 0;
  const tokens = ['new', 'newer'];
  let rejected = new Set(['old']);
  const sched = createScheduler({
    ...sess,
    now: clock.now,
    sleep: clock.sleep,
    rediscoverSession: async () => ({ token: tokens[rediscoverCalls++], identity }),
    fetchImpl: async (url, init) => {
      const auth = init.headers.Authorization;
      if (rejected.has(auth)) return json({ message: '401' }, 401);
      return json({ ok: auth });
    },
  });
  assert.deepEqual(await sched.request('GET', '/a'), { ok: 'new' });
  assert.equal(sess.token, 'new');
  rejected = new Set(['new']);
  sched.resetRunState();
  assert.deepEqual(await sched.request('GET', '/b'), { ok: 'newer' });
  assert.equal(sess.token, 'newer');
  assert.equal(rediscoverCalls, 2);
});

test('resetRunState clears a prior invalidation for the next run', async () => {
  const clock = autoClock();
  const sess = sessionFixture('old');
  let recovered = false;
  let fetches = 0;
  const sched = createScheduler({
    ...sess,
    now: clock.now,
    sleep: clock.sleep,
    rediscoverSession: async () => ({ token: recovered ? 'new' : 'old', identity }),
    fetchImpl: async (url, init) => {
      fetches++;
      if (init.headers.Authorization === 'old') return json({ message: '401' }, 401);
      return json({ ok: true });
    },
  });
  await assert.rejects(
    sched.request('GET', '/a'),
    (err) => err instanceof SessionInvalidatedError
  );
  await assert.rejects(
    sched.request('GET', '/b'),
    (err) => err instanceof SessionInvalidatedError
  );
  assert.equal(fetches, 1);
  recovered = true;
  sched.resetRunState();
  assert.deepEqual(await sched.request('GET', '/c'), { ok: true });
  assert.equal(sess.token, 'new');
});

test('401 rediscovers once with a new token and retries', async () => {
  const clock = autoClock();
  const sess = sessionFixture('old');
  let rediscoverCalls = 0;
  const fetchAuths = [];
  const sched = createScheduler({
    ...sess,
    now: clock.now,
    sleep: clock.sleep,
    rediscoverSession: async () => {
      rediscoverCalls++;
      return { token: 'new', identity, origin: { kind: 'desktop', label: 'Discord' } };
    },
    fetchImpl: async (url, init) => {
      fetchAuths.push(init.headers.Authorization);
      if (init.headers.Authorization === 'old') return json({ message: '401' }, 401);
      return json({ ok: true });
    },
  });
  const res = await sched.request('POST', '/quests/123456789012345678/enroll', {});
  assert.deepEqual(res, { ok: true });
  assert.equal(rediscoverCalls, 1);
  assert.equal(sess.token, 'new');
  assert.equal(fetchAuths.length, 2);
  assert.deepEqual(fetchAuths, ['old', 'new']);
});

test('401 with same rediscovered token aborts and blocks further requests', async () => {
  const clock = autoClock();
  let fetches = 0;
  const sched = createScheduler({
    ...sessionFixture('old'),
    now: clock.now,
    sleep: clock.sleep,
    rediscoverSession: async () => ({ token: 'old', identity }),
    fetchImpl: async () => {
      fetches++;
      return json({ message: '401' }, 401);
    },
  });
  await assert.rejects(
    sched.request('GET', '/quests/123456789012345678'),
    (err) => err instanceof SessionInvalidatedError
  );
  assert.equal(fetches, 1);
  await assert.rejects(
    sched.request('GET', '/quests/@me'),
    (err) => err instanceof SessionInvalidatedError
  );
  assert.equal(fetches, 1);
});

test('401 without rediscover callback invalidates immediately', async () => {
  const clock = autoClock();
  let fetches = 0;
  const sched = createScheduler({
    ...sessionFixture('old'),
    now: clock.now,
    sleep: clock.sleep,
    fetchImpl: async () => {
      fetches++;
      return json({ message: '401' }, 401);
    },
  });
  await assert.rejects(
    sched.request('GET', '/quests/@me'),
    (err) => err instanceof SessionInvalidatedError
  );
  assert.equal(fetches, 1);
});

test('401 with code 40001 is a route error, not session invalidation', async () => {
  const clock = autoClock();
  let rediscoverCalls = 0;
  const heartbeatCalls = [];
  const sched = createScheduler({
    ...sessionFixture('old'),
    now: clock.now,
    sleep: clock.sleep,
    rediscoverSession: async () => {
      rediscoverCalls++;
      return { token: 'new', identity };
    },
    fetchImpl: async (url) => {
      const text = String(url);
      if (text.endsWith('/heartbeat')) {
        heartbeatCalls.push(text);
        return json({ message: 'Unauthorized', code: 40001 }, 401);
      }
      return json({ ok: true });
    },
  });

  await assert.rejects(
    sched.request('POST', '/quests/123456789012345678/heartbeat', { application_id: '1', terminal: false }),
    (err) => err instanceof DiscordApiError && err.status === 401 && !(err instanceof SessionInvalidatedError)
  );
  assert.equal(heartbeatCalls.length, 1);
  assert.equal(rediscoverCalls, 0);

  // The token is still valid: later requests must go through normally.
  assert.deepEqual(await sched.request('GET', '/quests/@me'), { ok: true });
  assert.equal(rediscoverCalls, 0);
});

test('concurrent 401s share one rediscovery', async () => {
  const clock = autoClock();
  const sess = sessionFixture('old');
  let resolveRediscover;
  const rediscoverP = new Promise((resolve) => { resolveRediscover = resolve; });
  let rediscoverCalls = 0;
  const fetchAuths = [];
  const sched = createScheduler({
    ...sess,
    now: clock.now,
    sleep: clock.sleep,
    rediscoverSession: () => {
      rediscoverCalls++;
      return rediscoverP;
    },
    fetchImpl: async (url, init) => {
      fetchAuths.push(init.headers.Authorization);
      if (init.headers.Authorization === 'old') return json({ message: '401' }, 401);
      return json({ ok: true });
    },
  });
  const p1 = sched.request('GET', '/a');
  const p2 = sched.request('GET', '/b');
  await tick(); await tick(); await tick();

  assert.equal(rediscoverCalls, 1);
  assert.equal(fetchAuths.length, 2);
  assert.ok(fetchAuths.every((auth) => auth === 'old'));

  resolveRediscover({ token: 'new', identity });
  await tick(); await tick(); await tick();

  const results = await Promise.all([p1, p2]);
  assert.deepEqual(results, [{ ok: true }, { ok: true }]);
  assert.equal(rediscoverCalls, 1);
  assert.equal(fetchAuths.length, 4);
});

test('401 after a successful recovery invalidates', async () => {
  const clock = autoClock();
  let rediscoverCalls = 0;
  let fetches = 0;
  const sched = createScheduler({
    ...sessionFixture('old'),
    now: clock.now,
    sleep: clock.sleep,
    rediscoverSession: async () => {
      rediscoverCalls++;
      return { token: 'new', identity };
    },
    fetchImpl: async () => {
      fetches++;
      return json({ message: '401' }, 401);
    },
  });
  await assert.rejects(
    sched.request('GET', '/a'),
    (err) => err instanceof SessionInvalidatedError
  );
  assert.equal(rediscoverCalls, 1);
  assert.equal(fetches, 2);

  await assert.rejects(
    sched.request('GET', '/b'),
    (err) => err instanceof SessionInvalidatedError
  );
  assert.equal(rediscoverCalls, 1);
  assert.equal(fetches, 2);
});

test('request queued on a bucket gate rejects without fetching when session is invalidated', async () => {
  const clock = manualClock();
  const sess = sessionFixture('old');
  let questFetches = 0;
  const sched = createScheduler({
    ...sess,
    now: clock.now,
    sleep: clock.sleep,
    rediscoverSession: async () => ({ token: 'old', identity }),
    fetchImpl: async (url) => {
      const text = String(url);
      if (text.includes('/quests/')) {
        questFetches++;
        if (questFetches === 1) {
          return json({}, 200, {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset-after': '5',
          });
        }
        return json({ ok: true });
      }
      if (text.includes('/users/@me')) return json({ message: '401' }, 401);
      throw new Error('unexpected url ' + text);
    },
  });

  await sched.request('GET', '/quests/111111111111111111');
  const waiting = sched.request('GET', '/quests/222222222222222222');
  await tick(); await tick(); await tick();
  assert.ok(clock.sleeps.includes(5000));
  assert.equal(questFetches, 1);

  await assert.rejects(
    sched.request('GET', '/users/@me'),
    (err) => err instanceof SessionInvalidatedError
  );
  assert.equal(questFetches, 1);

  clock.flushAll();
  await assert.rejects(waiting, (err) => err instanceof SessionInvalidatedError);
  assert.equal(questFetches, 1);
});

test('serialKey serializes enrollments and applies spacing', async () => {
  const clock = autoClock();
  const events = [];
  let started = 0;
  let releaseFirst;
  const fetchImpl = (url, init) => {
    started++;
    const body = JSON.parse(init.body);
    events.push('start' + body.n);
    if (body.n === 1) {
      return new Promise((resolve) => {
        releaseFirst = () => {
          events.push('end' + body.n);
          resolve(json({ ok: body.n }));
        };
      });
    }
    events.push('end' + body.n);
    return Promise.resolve(json({ ok: body.n }));
  };
  const sched = createScheduler({
    ...sessionFixture('tok'),
    now: clock.now,
    sleep: clock.sleep,
    fetchImpl,
  });
  const p1 = sched.request(
    'POST', '/quests/111111111111111111/enroll', { n: 1 },
    { serialKey: 'enroll', spacingMs: 1000 }
  );
  const p2 = sched.request(
    'POST', '/quests/222222222222222222/enroll', { n: 2 },
    { serialKey: 'enroll', spacingMs: 1000 }
  );
  await tick(); await tick(); await tick();
  assert.equal(started, 1);
  assert.equal(typeof releaseFirst, 'function');

  releaseFirst();
  const results = await Promise.all([p1, p2]);
  assert.equal(results[0].ok, 1);
  assert.equal(results[1].ok, 2);
  assert.deepEqual(events, ['start1', 'end1', 'start2', 'end2']);
  assert.ok(clock.sleeps.includes(1000));
});
