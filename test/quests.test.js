'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const quests = require('../lib/quests');
const { SessionInvalidatedError } = require('../lib/discord');

const tick = () => new Promise((resolve) => setImmediate(resolve));
const START = 1_000_000;

function makeCtx(overrides = {}) {
  const calls = [];
  const logs = [];
  const sleeps = [];
  let t = overrides.startTime ?? 1_000_000;
  const ctx = {
    request: async (method, route, body, options = {}) => {
      calls.push({ method, route, body, options });
      return overrides.respond ? overrides.respond(method, route, body, options, calls) : {};
    },
    log: (...args) => logs.push(args.join(' ')),
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
    now: () => t,
    random: () => 0,
    androidIdentity: {
      kind: 'android',
      label: 'Discord Android',
      userAgent: 'Discord-Android/316011;RNA',
      properties: { os: 'Android' },
      buildNumber: 555555,
    },
    maxQuestMs: 3_600_000,
    enrollSpacingMs: 1000,
    getSession: () => ({
      token: 'tok',
      identity: { kind: 'desktop', label: 'Discord', userAgent: 'UA', properties: {} },
    }),
    activityFetch: async () => { throw new Error('unexpected activity fetch'); },
  };
  Object.assign(ctx, overrides.ctx || {});
  return { ctx, calls, logs, sleeps, setNow: (v) => { t = v; }, getNow: () => t };
}

function quest(overrides = {}) {
  const base = {
    id: '123456789012345678',
    config: {
      messages: { quest_name: 'Demo Quest' },
      application: { id: '999999999999999999', name: 'Demo App' },
      expires_at: new Date(9_000_000_000_000).toISOString(),
      task_config_v2: {
        tasks: {
          WATCH_VIDEO: {
            type: 'WATCH_VIDEO',
            target: 60,
            applications: [{ id: '888888888888888888' }],
          },
        },
      },
    },
    user_status: null,
  };
  const merged = { ...base, ...overrides };
  merged.config = { ...base.config, ...(overrides.config || {}) };
  return merged;
}

test('taskOf reads v2 config, prefers desktop over console, detects console', () => {
  const both = quest({
    config: {
      task_config_v2: {
        tasks: {
          PLAY_ON_XBOX: { type: 'PLAY_ON_XBOX', target: 60, applications: [{ id: 'xb' }] },
          PLAY_ON_DESKTOP: { type: 'PLAY_ON_DESKTOP', target: 30, applications: [{ id: 'desk' }] },
        },
      },
    },
  });
  let task = quests.taskOf(both);
  assert.equal(task.name, 'PLAY_ON_DESKTOP');
  assert.equal(task.applicationId, 'desk');
  assert.equal(task.target, 30);
  assert.equal(task.taskClass, 'desktop');

  const xbox = quest({
    config: {
      task_config_v2: {
        tasks: {
          PLAY_ON_XBOX: { type: 'PLAY_ON_XBOX', target: 60, applications: [{ id: 'xb' }] },
        },
      },
    },
  });
  task = quests.taskOf(xbox);
  assert.equal(task.name, 'PLAY_ON_XBOX');
  assert.equal(task.taskClass, 'console');

  const mobile = quest({
    config: {
      task_config_v2: {
        tasks: {
          WATCH_VIDEO_ON_MOBILE: { type: 'WATCH_VIDEO_ON_MOBILE', target: 30 },
        },
      },
    },
  });
  task = quests.taskOf(mobile);
  assert.equal(task.name, 'WATCH_VIDEO_ON_MOBILE');
  assert.equal(task.taskClass, 'video');

  const bothVideo = quest({
    config: {
      task_config_v2: {
        tasks: {
          WATCH_VIDEO: { type: 'WATCH_VIDEO', target: 60 },
          WATCH_VIDEO_ON_MOBILE: { type: 'WATCH_VIDEO_ON_MOBILE', target: 60 },
        },
      },
    },
  });
  task = quests.taskOf(bothVideo);
  assert.equal(task.name, 'WATCH_VIDEO');
  assert.equal(task.taskClass, 'video');
});

test('taskOf falls back to legacy application id and task_config', () => {
  const legacy = quest({
    config: {
      application: { id: 'app-legacy', name: 'Legacy App' },
      task_config_v2: undefined,
      task_config: {
        tasks: {
          WATCH_VIDEO: { target: 20 },
        },
      },
    },
  });
  const task = quests.taskOf(legacy);
  assert.equal(task.name, 'WATCH_VIDEO');
  assert.equal(task.applicationId, 'app-legacy');
  assert.equal(task.target, 20);
});

test('console-only quests are skipped without any request', async () => {
  for (const taskName of ['PLAY_ON_XBOX', 'PLAY_ON_PLAYSTATION']) {
    const { ctx, calls, logs } = makeCtx();
    const q = quest({
      config: {
        messages: { quest_name: `Quest ${taskName}` },
        task_config_v2: {
          tasks: {
            [taskName]: {
              type: taskName,
              target: 60,
              applications: [{ id: 'console-app' }],
            },
          },
        },
      },
    });
    const result = await quests.processQuest(q, ctx);
    assert.equal(result.outcome, 'skipped');
    assert.equal(calls.length, 0);
    const text = logs.join('\n');
    assert.ok(text.includes('requires a linked console'));
    assert.ok(text.includes(`Quest ${taskName}`));
    assert.ok(text.includes(taskName));
  }
});

test('unsupported task types and stream are skipped without requests', async () => {
  const streamQuest = quest({
    config: {
      task_config_v2: {
        tasks: {
          STREAM_ON_DESKTOP: { type: 'STREAM_ON_DESKTOP', target: 60 },
        },
      },
    },
  });
  const streamCtx = makeCtx();
  let result = await quests.processQuest(streamQuest, streamCtx.ctx);
  assert.equal(result.outcome, 'skipped');
  assert.equal(streamCtx.calls.length, 0);
  assert.ok(streamCtx.logs.join('\n').includes('STREAM_ON_DESKTOP'));

  const unknownQuest = quest({
    config: {
      task_config_v2: {
        tasks: {
          ACHIEVEMENT_IN_GAME: { type: 'ACHIEVEMENT_IN_GAME', target: 60 },
        },
      },
    },
  });
  const unknownCtx = makeCtx();
  result = await quests.processQuest(unknownQuest, unknownCtx.ctx);
  assert.equal(result.outcome, 'skipped');
  assert.equal(unknownCtx.calls.length, 0);
  assert.match(unknownCtx.logs.join('\n'), /not supported/i);
});

test('PLAY_ON_DESKTOP is skipped for a web session without any request', async () => {
  const built = makeCtx({
    ctx: {
      getSession: () => ({
        token: 'tok',
        identity: { kind: 'web', label: 'Google Chrome (Default)', userAgent: 'Chrome UA', properties: {} },
      }),
    },
  });
  const q = quest({
    config: {
      messages: { quest_name: 'Quest PLAY_ON_DESKTOP' },
      task_config_v2: {
        tasks: {
          PLAY_ON_DESKTOP: { type: 'PLAY_ON_DESKTOP', target: 60, applications: [{ id: 'app-123' }] },
        },
      },
    },
  });
  const result = await quests.processQuest(q, built.ctx);
  assert.equal(result.outcome, 'skipped');
  assert.equal(built.calls.length, 0);
  const text = built.logs.join('\n');
  assert.ok(text.includes('PLAY_ON_DESKTOP'));
  assert.match(text, /desktop session|desktop app/i);

  const activityBuilt = makeCtx({
    startTime: START,
    ctx: {
      getSession: () => ({
        token: 'tok',
        identity: { kind: 'web', label: 'Google Chrome (Default)', userAgent: 'Chrome UA', properties: {} },
      }),
    },
    respond: (method, route) => {
      if (route.endsWith('/enroll')) {
        return { enrolled_at: new Date(START).toISOString(), progress: {} };
      }
      if (route.endsWith('/heartbeat')) return { completed_at: 'done' };
      throw new Error(`unexpected ${method} ${route}`);
    },
  });
  const activityQuest = quest({
    config: {
      messages: { quest_name: 'Activity Quest' },
      task_config_v2: {
        tasks: {
          PLAY_ACTIVITY: { type: 'PLAY_ACTIVITY', target: 60, applications: [{ id: 'app-123' }] },
        },
      },
    },
  });
  const activityResult = await quests.processQuest(activityQuest, activityBuilt.ctx);
  assert.equal(activityResult.outcome, 'completed');
  assert.ok(activityBuilt.calls.some((call) => call.route.endsWith('/heartbeat')));

  const desktopBuilt = makeCtx({
    startTime: START,
    respond: (method, route) => {
      if (route.endsWith('/enroll')) {
        return { enrolled_at: new Date(START).toISOString(), progress: {} };
      }
      if (route.endsWith('/heartbeat')) return { completed_at: 'done' };
      throw new Error(`unexpected ${method} ${route}`);
    },
  });
  const desktopQuest = quest({
    config: {
      messages: { quest_name: 'Desktop Quest' },
      task_config_v2: {
        tasks: {
          PLAY_ON_DESKTOP: { type: 'PLAY_ON_DESKTOP', target: 60, applications: [{ id: 'app-123' }] },
        },
      },
    },
  });
  const desktopResult = await quests.processQuest(desktopQuest, desktopBuilt.ctx);
  assert.equal(desktopResult.outcome, 'completed');
  assert.ok(desktopBuilt.calls.some((call) => call.route.endsWith('/heartbeat')));
});

test('enroll desktop sends location 11 with enrollment serialization', async () => {
  const expected = { enrolled_at: new Date(START).toISOString(), progress: {} };
  const { ctx, calls } = makeCtx({ respond: () => expected });
  const q = quest();
  const returned = await quests.enroll(q, { ctx });
  assert.equal(returned, q);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].route, `/quests/${q.id}/enroll`);
  assert.deepEqual(calls[0].body, {
    location: 11,
    is_targeted: false,
    metadata_sealed: null,
    traffic_metadata_raw: null,
    traffic_metadata_sealed: null,
  });
  assert.equal(calls[0].options.serialKey, 'enroll');
  assert.equal(calls[0].options.spacingMs, ctx.enrollSpacingMs);
  assert.equal(calls[0].options.identity, undefined);
  assert.deepEqual(q.user_status, expected);
});

test('enroll mobile uses location 12 and never overrides the session identity', async () => {
  const { ctx, calls } = makeCtx({ respond: () => ({ enrolled_at: new Date(START).toISOString() }) });
  const q = quest();
  await quests.enroll(q, { mobile: true, ctx });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.location, 12);
  assert.equal(calls[0].options.identity, undefined);
  assert.equal(calls[0].options.serialKey, 'enroll');
});

test('enroll is a no-op when already enrolled', async () => {
  const { ctx, calls } = makeCtx();
  const q = quest();
  q.user_status = { enrolled_at: new Date().toISOString() };
  const before = { ...q.user_status };
  await quests.enroll(q, { ctx });
  assert.equal(calls.length, 0);
  assert.deepEqual(q.user_status, before);
});

test('doVideo stops as soon as completed_at is returned', async () => {
  const { ctx, calls, sleeps } = makeCtx({
    startTime: START,
    respond: (method, route) => {
      if (route === '/quests/123456789012345678/video-progress') {
        return { completed_at: new Date(START).toISOString() };
      }
      throw new Error(`unexpected ${method} ${route}`);
    },
  });
  const q = quest({ user_status: { enrolled_at: new Date(START).toISOString() } });
  await quests.doVideo(q, 60, 0, ctx);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.timestamp, 7);
  assert.equal(sleeps.length, 0);
});

test('doVideo clamps to target and sends one final timestamp when not completed', async () => {
  const { ctx, calls, sleeps } = makeCtx({
    startTime: START,
    respond: () => ({}),
  });
  const q = quest({ user_status: { enrolled_at: new Date(START).toISOString() } });
  await quests.doVideo(q, 10, 0, ctx);
  assert.deepEqual(calls.map((call) => call.body.timestamp), [7, 10, 10]);
  assert.ok(sleeps.includes(7000));
});

test('doVideo waits for the allowed window before posting when progress is ahead', async () => {
  const callTimes = [];
  const built = makeCtx({
    startTime: START,
    respond: (method, route) => {
      if (route === '/quests/123456789012345678/video-progress') {
        callTimes.push(built.getNow());
      }
      return {};
    },
  });
  const { ctx, calls } = built;
  const q = quest({ user_status: { enrolled_at: new Date(START).toISOString() } });
  await quests.doVideo(q, 57, 50, ctx);
  assert.ok(calls.length >= 1);
  assert.equal(calls[0].body.timestamp, 57);
  assert.ok(callTimes[0] - START >= 47_000);
  assert.ok(callTimes.every((time) => time - START >= 47_000));
});

test('doVideo rejects missing enrolled_at and deadline overrun', async () => {
  const missingCtx = makeCtx({ startTime: START });
  const missing = quest({ user_status: null });
  await assert.rejects(
    quests.doVideo(missing, 60, 0, missingCtx.ctx),
    /missing or invalid enrolled_at/
  );

  const nullEnrolledCtx = makeCtx({ startTime: START });
  const nullEnrolled = quest({ user_status: { enrolled_at: null } });
  await assert.rejects(
    quests.doVideo(nullEnrolled, 60, 0, nullEnrolledCtx.ctx),
    /missing or invalid enrolled_at/
  );

  const deadlineCtx = makeCtx({
    startTime: START,
    ctx: { maxQuestMs: 1000 },
    respond: () => ({}),
  });
  const overrun = quest({ user_status: { enrolled_at: new Date(START).toISOString() } });
  await assert.rejects(
    quests.doVideo(overrun, 60, 0, deadlineCtx.ctx),
    /deadline/
  );
  assert.ok(deadlineCtx.sleeps.includes(7000));
});

test('doHeartbeat uses configured application id and terminal call', async () => {
  const { ctx, calls, logs, sleeps } = makeCtx({
    startTime: START,
    respond: (method, route, body, options, allCalls) => {
      if (allCalls.length === 1) return { progress: {}, completed_at: null };
      return { completed_at: 'done' };
    },
  });
  const q = quest({
    config: {
      task_config_v2: {
        tasks: {
          PLAY_ON_DESKTOP: {
            type: 'PLAY_ON_DESKTOP',
            target: 60,
            applications: [{ id: 'app-123' }],
          },
        },
      },
    },
  });
  await quests.doHeartbeat(q, 'PLAY_ON_DESKTOP', 60, ctx);
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(call.method, 'POST');
    assert.equal(call.route, `/quests/${q.id}/heartbeat`);
  }
  assert.deepEqual(calls.map((call) => call.body), [
    { application_id: 'app-123', terminal: false },
    { application_id: 'app-123', terminal: false },
    { application_id: 'app-123', terminal: true },
  ]);
  assert.ok(logs.join('\n').includes('1 minute(s) left'));
  assert.ok(sleeps.includes(20000));
});

test('doHeartbeat PLAY_ACTIVITY uses stream_key', async () => {
  const { ctx, calls } = makeCtx({
    startTime: START,
    respond: () => ({ completed_at: 'done' }),
  });
  const q = quest({
    config: {
      task_config_v2: {
        tasks: {
          PLAY_ACTIVITY: {
            type: 'PLAY_ACTIVITY',
            target: 60,
            applications: [{ id: 'app-123' }],
          },
        },
      },
    },
  });
  await quests.doHeartbeat(q, 'PLAY_ACTIVITY', 60, ctx);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, { stream_key: 'call:1:1', terminal: false });
  assert.equal('application_id' in calls[0].body, false);
  assert.deepEqual(calls[1].body, { stream_key: 'call:1:1', terminal: true });
});

test('doAchievement completes proxy flow and deletes grant', async () => {
  const activityCalls = [];
  const { ctx, calls } = makeCtx({
    respond: (method, route) => {
      if (method === 'POST' && route.startsWith('/oauth2/authorize?')) {
        return { location: 'https://discord.com/oauth2/authorized?code=CODE123' };
      }
      if (method === 'POST' && route === '/applications/app-123/proxy-tickets') {
        return { ticket: 'TICKET' };
      }
      if (method === 'GET' && route === '/oauth2/tokens') {
        return [{ id: 'grant1', application: { id: 'app-123' } }];
      }
      if (method === 'DELETE' && route === '/oauth2/tokens/grant1') {
        return null;
      }
      throw new Error(`unexpected ${method} ${route}`);
    },
    ctx: {
      activityFetch: async (url, init = {}) => {
        activityCalls.push({
          url: String(url),
          method: init.method,
          headers: { ...(init.headers || {}) },
          body: init.body ? JSON.parse(init.body) : undefined,
        });
        if (String(url).includes('.proxy/acf/authorize')) {
          return new Response(JSON.stringify({ token: 'ACTIVITY_TOKEN' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (String(url).includes('.proxy/acf/quest/progress')) {
          return new Response(JSON.stringify({ status: 'ok' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`unexpected activity fetch ${url}`);
      },
    },
  });
  const q = quest({
    config: {
      task_config_v2: {
        tasks: {
          ACHIEVEMENT_IN_ACTIVITY: {
            type: 'ACHIEVEMENT_IN_ACTIVITY',
            target: 5,
            applications: [{ id: 'app-123' }],
          },
        },
      },
    },
  });
  await quests.doAchievement(q, ctx);

  const authorize = activityCalls.find((call) => call.url.includes('.proxy/acf/authorize'));
  const progress = activityCalls.find((call) => call.url.includes('.proxy/acf/quest/progress'));
  assert.ok(authorize);
  assert.ok(progress);
  assert.equal(authorize.url, 'https://app-123.discordsays.com/.proxy/acf/authorize');
  assert.equal(authorize.headers['X-Auth-Token'], '');
  assert.equal(progress.url, 'https://app-123.discordsays.com/.proxy/acf/quest/progress');
  assert.equal(progress.headers['X-Auth-Token'], 'ACTIVITY_TOKEN');
  assert.equal(progress.headers['User-Agent'], 'UA');
  const superProps = JSON.parse(
    Buffer.from(progress.headers['x-super-properties'], 'base64').toString('utf8')
  );
  assert.equal(superProps.browser_user_agent, 'UA');
  const referer = new URL(progress.headers.Referer);
  assert.equal(referer.searchParams.get('discord_proxy_ticket'), 'TICKET');
  assert.equal(referer.searchParams.get('platform'), 'desktop');
  assert.deepEqual(progress.body, { progress: 5, quest_id: q.id });
  assert.equal(calls.filter((call) => call.method === 'DELETE').length, 1);
  assert.equal(calls.find((call) => call.method === 'DELETE').route, '/oauth2/tokens/grant1');

  const missingCtx = makeCtx({
    respond: (method, route) => {
      if (method === 'POST' && route.startsWith('/oauth2/authorize?')) {
        return { location: 'https://discord.com/oauth2/authorized?state=x' };
      }
      throw new Error(`unexpected ${method} ${route}`);
    },
  });
  const missingQuest = quest({
    config: {
      task_config_v2: {
        tasks: {
          ACHIEVEMENT_IN_ACTIVITY: {
            type: 'ACHIEVEMENT_IN_ACTIVITY',
            target: 5,
            applications: [{ id: 'app-123' }],
          },
        },
      },
    },
  });
  await assert.rejects(
    quests.doAchievement(missingQuest, missingCtx.ctx),
    /No OAuth authorization code/
  );
});

test('doAchievement times out a hanging activity request', async () => {
  const { ctx } = makeCtx({
    respond: (method, route) => {
      if (method === 'POST' && route.startsWith('/oauth2/authorize?')) {
        return { location: 'https://discord.com/oauth2/authorized?code=CODE123' };
      }
      if (method === 'POST' && route === '/applications/app-123/proxy-tickets') {
        return { ticket: 'TICKET' };
      }
      throw new Error(`unexpected ${method} ${route}`);
    },
    ctx: {
      activityTimeoutMs: 10,
      activityFetch: () => new Promise(() => {}),
    },
  });
  const q = quest({
    config: {
      task_config_v2: {
        tasks: {
          ACHIEVEMENT_IN_ACTIVITY: {
            type: 'ACHIEVEMENT_IN_ACTIVITY',
            target: 5,
            applications: [{ id: 'app-123' }],
          },
        },
      },
    },
  });
  await assert.rejects(
    quests.doAchievement(q, ctx),
    /Activity request timed out after 10ms/
  );
});

test('doAchievement enforces the quest deadline before activity requests', async () => {
  let activityCalls = 0;
  const built = makeCtx({
    startTime: START,
    respond: (method, route) => {
      if (method === 'POST' && route.startsWith('/oauth2/authorize?')) {
        return { location: 'https://discord.com/oauth2/authorized?code=CODE123' };
      }
      if (method === 'POST' && route === '/applications/app-123/proxy-tickets') {
        built.setNow(START + 2000);
        return { ticket: 'TICKET' };
      }
      throw new Error(`unexpected ${method} ${route}`);
    },
    ctx: {
      maxQuestMs: 1000,
      activityFetch: async () => {
        activityCalls++;
        return new Response('{}');
      },
    },
  });
  const q = quest({
    config: {
      task_config_v2: {
        tasks: {
          ACHIEVEMENT_IN_ACTIVITY: {
            type: 'ACHIEVEMENT_IN_ACTIVITY',
            target: 5,
            applications: [{ id: 'app-123' }],
          },
        },
      },
    },
  });
  await assert.rejects(quests.doAchievement(q, built.ctx), /deadline/);
  assert.equal(activityCalls, 0);
});

test('questDeadline uses expiry cap and fallback; selectActiveQuests filters', () => {
  const now = 1000;
  const maxQuestMs = 3_600_000;
  const futureQuest = quest({ config: { expires_at: new Date(10_000_000).toISOString() } });
  assert.equal(quests.questDeadline(futureQuest, now, maxQuestMs), now + maxQuestMs);

  const earlyQuest = quest({ config: { expires_at: new Date(5000).toISOString() } });
  assert.equal(quests.questDeadline(earlyQuest, now, maxQuestMs), 5000);

  const invalidQuest = quest({ config: { expires_at: 'not-a-date' } });
  assert.equal(quests.questDeadline(invalidQuest, now, maxQuestMs), now + maxQuestMs);

  const missingQuest = quest();
  delete missingQuest.config.expires_at;
  assert.equal(quests.questDeadline(missingQuest, now, maxQuestMs), now + maxQuestMs);

  const active = quest({ id: '100000000000000001', config: { expires_at: new Date(10_000_000).toISOString() } });
  const completed = quest({
    id: '100000000000000002',
    config: { expires_at: new Date(10_000_000).toISOString() },
    user_status: { completed_at: new Date().toISOString() },
  });
  const claimed = quest({
    id: '100000000000000003',
    config: { expires_at: new Date(10_000_000).toISOString() },
    user_status: { claimed_at: new Date().toISOString() },
  });
  const expired = quest({ id: '100000000000000004', config: { expires_at: new Date(now - 1).toISOString() } });
  const invalid = quest({ id: '100000000000000005', config: { expires_at: 'bad' } });
  const missingExpiry = quest({ id: '100000000000000006' });
  delete missingExpiry.config.expires_at;

  const selected = quests.selectActiveQuests(
    [active, completed, claimed, expired, invalid, missingExpiry],
    now
  );
  assert.deepEqual(selected, [active]);
});

test('mapWithConcurrency bounds active workers and stops dispatching on error', async () => {
  const gates = new Map();
  const started = [];
  let active = 0;
  let maxActive = 0;
  const worker = (item) => {
    started.push(item);
    active += 1;
    maxActive = Math.max(maxActive, active);
    return new Promise((resolve) => {
      gates.set(item, () => {
        active -= 1;
        resolve(item * 10);
      });
    });
  };

  const pending = quests.mapWithConcurrency([1, 2, 3, 4], 2, worker);
  await tick();
  assert.deepEqual(started, [1, 2]);
  assert.equal(maxActive, 2);

  gates.get(1)();
  await tick();
  assert.deepEqual(started, [1, 2, 3]);

  gates.get(2)();
  await tick();
  assert.deepEqual(started, [1, 2, 3, 4]);

  gates.get(3)();
  gates.get(4)();
  const results = await pending;
  assert.deepEqual(results, [10, 20, 30, 40]);
  assert.equal(maxActive, 2);

  const fatalStarted = [];
  let rejectFirst;
  let resolveSecond;
  const fatalWorker = (item) => {
    fatalStarted.push(item);
    if (item === 1) {
      return new Promise((_, reject) => { rejectFirst = reject; });
    }
    return new Promise((resolve) => { resolveSecond = resolve; });
  };
  const fatal = quests.mapWithConcurrency([1, 2, 3, 4], 2, fatalWorker);
  await tick();
  assert.deepEqual(fatalStarted, [1, 2]);

  rejectFirst(new SessionInvalidatedError());
  await tick();
  assert.deepEqual(fatalStarted, [1, 2]);

  resolveSecond('ok');
  await assert.rejects(fatal, (error) => error instanceof SessionInvalidatedError);
  await tick();
  assert.deepEqual(fatalStarted, [1, 2]);
});

test('runQuests isolates one failed quest and completes the rest', async () => {
  const a = quest({
    id: '200000000000000001',
    config: {
      messages: { quest_name: 'Quest A' },
      task_config_v2: {
        tasks: { WATCH_VIDEO: { type: 'WATCH_VIDEO', target: 60 } },
      },
    },
  });
  const b = quest({
    id: '200000000000000002',
    config: {
      messages: { quest_name: 'Quest B' },
      task_config_v2: {
        tasks: { WATCH_VIDEO: { type: 'WATCH_VIDEO', target: 60 } },
      },
    },
  });
  const { ctx, logs } = makeCtx({
    startTime: START,
    respond: (method, route) => {
      if (route === `/quests/${a.id}/enroll`) throw new Error('boom');
      if (route === `/quests/${b.id}/enroll`) {
        return { enrolled_at: new Date(START).toISOString(), progress: {} };
      }
      if (route === `/quests/${b.id}/video-progress`) {
        return { completed_at: new Date(START).toISOString() };
      }
      throw new Error(`unexpected ${method} ${route}`);
    },
  });

  const results = await quests.runQuests([a, b], ctx, { concurrency: 1 });
  assert.deepEqual(results.map((result) => result.outcome), ['failed', 'completed']);
  const text = logs.join('\n');
  assert.ok(text.includes('Failed'));
  assert.ok(text.includes('Completed:'));
});
