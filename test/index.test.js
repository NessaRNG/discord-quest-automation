'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SessionInvalidatedError } = require('../lib/discord');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dqa-daemon-'));

let networkFetchCalls = 0;
const realFetch = global.fetch;
global.fetch = (...args) => {
  networkFetchCalls += 1;
  return Promise.reject(new Error(`unexpected real fetch: ${String(args[0])}`));
};
const index = require('../index');

const APP_HTML = '<script src="/assets/web.abcdef12.js"></script>';
const APP_JS = 'buildNumber:"612123"';

const jsonResponse = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json' },
});

function createFakeFetch(apiHandler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const method = init.method || 'GET';
    const record = {
      url: String(url),
      pathname: parsed.pathname,
      method,
      init,
    };
    calls.push(record);
    if (String(url) === 'https://discord.com/app') {
      return new Response(APP_HTML, { status: 200 });
    }
    if (String(url) === 'https://discord.com/assets/web.abcdef12.js') {
      return new Response(APP_JS, { status: 200 });
    }
    if (parsed.pathname === '/api/v9/users/@me') {
      return jsonResponse({ username: 'tester', id: '123456789' });
    }
    return apiHandler({
      url: String(url),
      pathname: parsed.pathname,
      method,
      init,
      calls,
    });
  };
  return { fetchImpl, calls };
}

function makeQuest(id, name, taskName, overrides = {}) {
  const base = {
    id,
    config: {
      messages: { quest_name: name },
      application: { id: '999999999999999999', name: 'Demo App' },
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      task_config_v2: {
        tasks: {
          [taskName]: {
            type: taskName,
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

async function captureLogs(fn) {
  const logs = [];
  const original = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };
  try {
    const value = await fn();
    return { value, logs };
  } finally {
    console.log = original;
  }
}

test('api rejects before runtime is initialized', async () => {
  await assert.rejects(
    index.api('GET', '/quests/@me'),
    /Runtime not initialized/
  );
  assert.equal(networkFetchCalls, 0);
});

test('require does not run main and exposes legacy exports', () => {
  const legacy = [
    'clearLog',
    'loadEnvFile',
    'extractTokensFromBuffer',
    'collectCandidateTokens',
    'validateToken',
    'discoverToken',
    'resolveToken',
    'describeAccount',
    'taskOf',
    'api',
    'questDeadline',
    'doVideo',
    'doHeartbeat',
    'doAchievement',
    'run',
    'initRuntime',
  ];
  for (const name of legacy) {
    assert.equal(typeof index[name], 'function', name);
  }
  assert.equal(networkFetchCalls, 0);
});

test('initRuntime and dry-run list active quests without actions', async () => {
  const activeWatch = makeQuest('300000000000000001', 'Demo Quest', 'WATCH_VIDEO');
  const activeConsole = makeQuest('300000000000000002', 'Console Quest', 'PLAY_ON_XBOX');
  const expired = makeQuest('300000000000000003', 'Expired Quest', 'WATCH_VIDEO');
  expired.config.expires_at = new Date(Date.now() - 60_000).toISOString();
  const completed = makeQuest('300000000000000004', 'Completed Quest', 'WATCH_VIDEO', {
    user_status: { completed_at: new Date().toISOString() },
  });
  const questData = {
    quests: [activeWatch, activeConsole, expired, completed],
    quest_enrollment_blocked_until: null,
  };
  const { fetchImpl, calls } = createFakeFetch(({ pathname }) => {
    if (pathname === '/api/v9/quests/@me') return jsonResponse(questData);
    throw new Error(`unexpected request ${pathname}`);
  });

  const rt = await index.initRuntime({
    env: { TOKEN: 'env-token' },
    fetchImpl,
    log: () => {},
  });
  assert.equal(rt.session.source, 'environment');

  const { logs } = await captureLogs(() => index.run({ dryRun: true }));
  const text = logs.join('\n');
  assert.ok(text.includes('Found 2 active quest(s) from 4 total.'));
  assert.ok(text.includes('[DRY RUN] Demo Quest [WATCH_VIDEO]'));
  const consoleLine = logs.find((line) =>
    line.includes('[DRY RUN]') && line.includes('PLAY_ON_XBOX'));
  assert.ok(consoleLine);
  assert.ok(consoleLine.includes('requires a linked console'));
  assert.ok(text.includes('Run finished.'));
  assert.ok(!text.includes('env-token'));
  assert.ok(calls.every((call) =>
    !call.pathname.includes('/enroll') &&
    !call.pathname.includes('/video-progress') &&
    !call.pathname.includes('/heartbeat')));
});

test('run executes video quest and skips console quest with no console/heartbeat calls', async () => {
  const watch = makeQuest('310000000000000001', 'Demo Quest', 'WATCH_VIDEO');
  const xbox = makeQuest('310000000000000002', 'Console Quest', 'PLAY_ON_XBOX');
  const questData = {
    quests: [watch, xbox],
    quest_enrollment_blocked_until: null,
  };
  const { fetchImpl, calls } = createFakeFetch(({ pathname, method }) => {
    if (pathname === '/api/v9/quests/@me') return jsonResponse(questData);
    if (method === 'POST' && pathname === `/api/v9/quests/${watch.id}/enroll`) {
      return jsonResponse({ enrolled_at: new Date().toISOString(), progress: {} });
    }
    if (method === 'POST' && pathname === `/api/v9/quests/${watch.id}/video-progress`) {
      return jsonResponse({ completed_at: new Date().toISOString() });
    }
    throw new Error(`unexpected request ${method} ${pathname}`);
  });

  await index.initRuntime({
    env: { TOKEN: 'env-token' },
    fetchImpl,
    log: () => {},
  });

  const { logs } = await captureLogs(() => index.run({ concurrency: 1 }));
  const enrollCalls = calls.filter((call) => call.pathname.endsWith('/enroll'));
  const progressCalls = calls.filter((call) => call.pathname.endsWith('/video-progress'));
  assert.equal(enrollCalls.length, 1);
  assert.equal(enrollCalls[0].pathname, `/api/v9/quests/${watch.id}/enroll`);
  assert.equal(progressCalls.length, 1);
  assert.equal(progressCalls[0].pathname, `/api/v9/quests/${watch.id}/video-progress`);
  assert.ok(calls.every((call) => !call.url.includes('/heartbeat')));
  assert.ok(calls.every((call) => !call.url.includes('/console/')));
  assert.ok(calls.every((call) => !call.pathname.includes(xbox.id)));
  const text = logs.join('\n');
  assert.ok(text.includes('requires a linked console'));
  assert.ok(text.includes('Completed: Demo Quest'));
  assert.ok(text.includes('Run finished.'));
});

test('run aborts with SessionInvalidatedError on 401 and stops further quests', async () => {
  const first = makeQuest('320000000000000001', 'Watch One', 'WATCH_VIDEO');
  const second = makeQuest('320000000000000002', 'Watch Two', 'WATCH_VIDEO');
  const questData = {
    quests: [first, second],
    quest_enrollment_blocked_until: null,
  };
  let enrollCount = 0;
  const { fetchImpl, calls } = createFakeFetch(({ pathname, method }) => {
    if (pathname === '/api/v9/quests/@me') return jsonResponse(questData);
    if (method === 'POST' && pathname.endsWith('/enroll')) {
      enrollCount += 1;
      return jsonResponse({ message: '401: Unauthorized', code: 0 }, 401);
    }
    throw new Error(`unexpected request ${method} ${pathname}`);
  });

  const rt = await index.initRuntime({
    env: { TOKEN: 'env-token' },
    fetchImpl,
    log: () => {},
    rediscoverSession: async () => null,
  });
  const beforeSession = rt.session;
  const beforeToken = rt.session.token;

  const { logs } = await captureLogs(() =>
    assert.rejects(
      index.run({ concurrency: 1 }),
      (error) => error instanceof SessionInvalidatedError
    )
  );

  assert.equal(enrollCount, 1);
  assert.equal(calls.filter((call) => call.pathname.endsWith('/enroll')).length, 1);
  assert.equal(calls.filter((call) => call.pathname.includes('/video-progress')).length, 0);
  assert.equal(rt.session, beforeSession);
  assert.equal(rt.session.token, beforeToken);
  assert.ok(!logs.join('\n').includes('env-token'));
});

test('each run gets a fresh 401 recovery allowance', async () => {
  let rediscoverCount = 0;
  let rejected = new Set(['token-1']);
  const { fetchImpl, calls } = createFakeFetch(({ pathname, init }) => {
    if (pathname === '/api/v9/quests/@me') {
      if (rejected.has(init.headers.Authorization)) {
        return jsonResponse({ message: '401: Unauthorized', code: 0 }, 401);
      }
      return jsonResponse({ quests: [], quest_enrollment_blocked_until: null });
    }
    throw new Error(`unexpected request ${pathname}`);
  });
  const rt = await index.initRuntime({
    env: { TOKEN: 'token-1' },
    fetchImpl,
    log: () => {},
    rediscoverSession: async () => {
      rediscoverCount += 1;
      return {
        token: `token-${rediscoverCount + 1}`,
        identity: rt.session.identity,
      };
    },
  });

  await captureLogs(() => index.run({ dryRun: true }));
  assert.equal(rt.session.token, 'token-2');
  rejected = new Set(['token-2']);
  await captureLogs(() => index.run({ dryRun: true }));
  assert.equal(rt.session.token, 'token-3');
  assert.equal(rediscoverCount, 2);
  assert.ok(calls.every((call) => !call.url.includes('token-')));
});

test('legacy wrappers delegate with current runtime', async () => {
  const watch = makeQuest('330000000000000001', 'Demo Quest', 'WATCH_VIDEO');
  watch.user_status = { enrolled_at: new Date().toISOString(), progress: {} };
  const questData = {
    quests: [watch],
    quest_enrollment_blocked_until: null,
  };
  const { fetchImpl, calls } = createFakeFetch(({ pathname, method }) => {
    if (pathname === '/api/v9/quests/@me') return jsonResponse(questData);
    if (method === 'POST' && pathname === `/api/v9/quests/${watch.id}/video-progress`) {
      return jsonResponse({ completed_at: new Date().toISOString() });
    }
    throw new Error(`unexpected request ${method} ${pathname}`);
  });

  await index.initRuntime({
    env: { TOKEN: 'env-token' },
    fetchImpl,
    log: () => {},
  });

  const task = index.taskOf(watch);
  assert.equal(task.name, 'WATCH_VIDEO');
  assert.equal(task.taskClass, 'video');
  assert.equal(typeof index.questDeadline(watch), 'number');

  const data = await index.api('GET', '/quests/@me');
  assert.deepEqual(data, questData);

  await captureLogs(() => index.doVideo(watch, 60, 0));
  const progressCalls = calls.filter((call) =>
    call.pathname === `/api/v9/quests/${watch.id}/video-progress`);
  assert.equal(progressCalls.length, 1);
});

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
  const fetchImpl = async (url) => {
    const { pathname } = new URL(String(url));
    if (pathname === '/api/v9/users/@me') {
      return jsonResponse({ message: '401: Unauthorized', code: 0 }, 401);
    }
    if (String(url) === 'https://discord.com/app') return new Response(APP_HTML, { status: 200 });
    if (String(url) === 'https://discord.com/assets/web.abcdef12.js') {
      return new Response(APP_JS, { status: 200 });
    }
    throw new Error(`unexpected request ${url}`);
  };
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

test('run keeps one client identity, including mobile quest enrollment', async () => {
  const mobile = makeQuest('350000000000000001', 'Mobile Quest', 'WATCH_VIDEO_ON_MOBILE');
  const questData = { quests: [mobile], quest_enrollment_blocked_until: null };
  const { fetchImpl, calls } = createFakeFetch(({ pathname, method }) => {
    if (pathname === '/api/v9/quests/@me') return jsonResponse(questData);
    if (method === 'POST' && pathname.endsWith('/enroll')) {
      return jsonResponse({ enrolled_at: new Date().toISOString(), progress: {} });
    }
    if (method === 'POST' && pathname.endsWith('/video-progress')) {
      return jsonResponse({ completed_at: new Date().toISOString() });
    }
    throw new Error(`unexpected request ${method} ${pathname}`);
  });

  const rt = await index.initRuntime({
    env: { TOKEN: 'env-token' },
    fetchImpl,
    log: () => {},
  });
  const sessionUa = rt.session.identity.userAgent;
  await captureLogs(() => index.run({ concurrency: 1 }));

  const questCalls = calls.filter((call) => call.pathname.startsWith('/api/v9/quests'));
  assert.ok(questCalls.length >= 3, `expected list, enroll and progress; got ${questCalls.length}`);
  for (const call of questCalls) {
    assert.equal(call.init.headers['User-Agent'], sessionUa);
    assert.doesNotMatch(call.init.headers['User-Agent'], /Android/);
  }
});

test('run skips PLAY_ON_DESKTOP for a web session and completes the rest', async () => {
  const desktop = makeQuest('360000000000000001', 'Desktop Quest', 'PLAY_ON_DESKTOP');
  const video = makeQuest('360000000000000002', 'Video Quest', 'WATCH_VIDEO', {
    user_status: { enrolled_at: new Date(Date.now() - 60_000).toISOString(), progress: {} },
  });
  const questData = { quests: [desktop, video], quest_enrollment_blocked_until: null };
  const { fetchImpl, calls } = createFakeFetch(({ pathname, method }) => {
    if (pathname === '/api/v9/quests/@me') return jsonResponse(questData);
    if (method === 'POST' && pathname === `/api/v9/quests/${video.id}/video-progress`) {
      return jsonResponse({ completed_at: new Date().toISOString() });
    }
    if (method === 'POST' && pathname === `/api/v9/quests/${desktop.id}/heartbeat`) {
      return jsonResponse({ message: 'Unauthorized', code: 40001 }, 401);
    }
    throw new Error(`unexpected request ${method} ${pathname}`);
  });

  await index.initRuntime({ env: { TOKEN: 'env-token' }, fetchImpl, log: () => {} });
  const { logs } = await captureLogs(() => index.run({ concurrency: 1 }));
  const text = logs.join('\n');
  assert.ok(text.includes('Skipping "Desktop Quest" [PLAY_ON_DESKTOP]'));
  assert.equal(calls.filter((call) => call.pathname.endsWith('/heartbeat')).length, 0);
  assert.ok(calls.some((call) => call.pathname === `/api/v9/quests/${video.id}/video-progress`));
  assert.ok(text.includes('Run finished.'));
});

test('initRuntime uses a pre-resolved session without a validation request', async () => {
  const { fetchImpl, calls } = createFakeFetch(() => jsonResponse({}));
  const preset = {
    token: 'preset-token',
    identity: {
      kind: 'web',
      label: 'Chrome (live)',
      browser: 'Chrome',
      userAgent: 'Mozilla/5.0 Chrome/159.0.0.0 Safari/537.36',
      properties: { browser: 'Chrome', client_build_number: 698700 },
      buildNumber: 698700,
      replayHeaders: {},
    },
    source: 'local storage discovery',
    origin: { kind: 'web', browser: 'Chrome', label: 'Chrome' },
  };
  const rt = await index.initRuntime({
    env: {},
    fetchImpl,
    log: () => {},
    directories: [],
    captureSession: async () => { throw new Error('no client'); },
    session: preset,
  });
  assert.equal(rt.session, preset);
  assert.equal(calls.filter((call) => call.pathname === '/api/v9/users/@me').length, 0);
});

test('parseArgs reads daemon flags and validates the interval', () => {
  assert.deepEqual(index.parseArgs([]), {
    background: false, stop: false, child: false, intervalMinutes: null,
  });
  assert.deepEqual(index.parseArgs(['--background', '--interval', '15']), {
    background: true, stop: false, child: false, intervalMinutes: 15,
  });
  assert.equal(index.parseArgs(['-b']).background, true);
  assert.equal(index.parseArgs(['--interval=45']).intervalMinutes, 45);
  assert.equal(index.parseArgs(['--stop']).stop, true);
  assert.equal(index.parseArgs(['--daemon-child']).child, true);
  assert.throws(() => index.parseArgs(['--interval', '0']), /Invalid --interval/);
  assert.throws(() => index.parseArgs(['--interval', 'abc']), /Invalid --interval/);
  assert.throws(() => index.parseArgs(['--interval']), /Invalid --interval/);
});

test('pid file helpers read, write, and clear the daemon pid', () => {
  const file = path.join(tmpDir(), '.daemon.pid');
  assert.equal(index.readDaemonPid(file), null);
  index.writeDaemonPid(file, 4321);
  assert.equal(index.readDaemonPid(file), 4321);
  index.writeDaemonPid(file, 5678);
  assert.equal(index.readDaemonPid(file), 5678);
  index.removeDaemonPid(file);
  assert.equal(index.readDaemonPid(file), null);
  index.removeDaemonPid(file);
});

test('isProcessRunning reports whether a pid exists', () => {
  assert.equal(index.isProcessRunning(123, () => true), true);
  assert.equal(index.isProcessRunning(123, () => {
    const error = new Error('gone');
    error.code = 'ESRCH';
    throw error;
  }), false);
  assert.equal(index.isProcessRunning(123, () => {
    const error = new Error('denied');
    error.code = 'EPERM';
    throw error;
  }), true);
});

test('startDaemon spawns a detached child, writes the pid, and refuses a second start', () => {
  const dir = tmpDir();
  const pidFile = path.join(dir, '.daemon.pid');
  const logFile = path.join(dir, 'daemon.log');
  const calls = [];
  const child = { pid: 999, unref() { calls.push('unref'); } };
  const spawn = (cmd, args, options) => { calls.push({ cmd, args, options }); return child; };

  const result = index.startDaemon({
    intervalMinutes: 30, pidFile, logFile, spawn, execPath: 'node.exe', scriptPath: 'index.js',
  });
  assert.equal(result.pid, 999);
  assert.equal(result.logFile, logFile);
  assert.equal(index.readDaemonPid(pidFile), 999);
  assert.equal(calls[0].cmd, 'node.exe');
  assert.deepEqual(calls[0].args, ['index.js', '--daemon-child', '--interval', '30']);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.windowsHide, true);
  assert.ok(calls.includes('unref'));

  assert.throws(() => index.startDaemon({
    intervalMinutes: 30, pidFile, logFile, spawn, isRunning: () => true,
  }), /already running/);
});

test('startDaemon clears a stale pid file', () => {
  const dir = tmpDir();
  const pidFile = path.join(dir, '.daemon.pid');
  const logFile = path.join(dir, 'daemon.log');
  index.writeDaemonPid(pidFile, 111);
  const result = index.startDaemon({
    intervalMinutes: 5, pidFile, logFile, spawn: () => ({ pid: 222, unref() {} }),
    isRunning: () => false,
  });
  assert.equal(result.pid, 222);
  assert.equal(index.readDaemonPid(pidFile), 222);
});

test('stopDaemon kills a running daemon and clears a stale or missing pid', () => {
  const pidFile = path.join(tmpDir(), '.daemon.pid');
  assert.deepEqual(index.stopDaemon({ pidFile }), { stopped: false, reason: 'not running' });

  index.writeDaemonPid(pidFile, 321);
  const killed = [];
  const result = index.stopDaemon({ pidFile, isRunning: () => true, kill: (pid) => killed.push(pid) });
  assert.deepEqual(result, { stopped: true, pid: 321 });
  assert.deepEqual(killed, [321]);
  assert.equal(index.readDaemonPid(pidFile), null);

  index.writeDaemonPid(pidFile, 654);
  const stale = index.stopDaemon({ pidFile, isRunning: () => false });
  assert.deepEqual(stale, { stopped: false, reason: 'stale pid removed' });
  assert.equal(index.readDaemonPid(pidFile), null);
});

test('daemonLoop keeps going after a failed pass and sleeps between passes', async () => {
  const events = [];
  let attempts = 0;
  await assert.rejects(
    index.daemonLoop({
      intervalMs: 1000,
      pass: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error(`boom ${attempts}`);
        events.push('pass-ok');
      },
      sleep: async (ms) => {
        events.push(`sleep-${ms}`);
        if (events.filter((entry) => entry.startsWith('sleep')).length >= 3) {
          throw new Error('stop');
        }
      },
      log: (line) => events.push(`log:${line}`),
    }),
    /stop/
  );
  assert.equal(attempts, 3);
  assert.ok(events.some((entry) => entry.startsWith('log:') && entry.includes('boom 1')));
  assert.ok(events.includes('pass-ok'));
  assert.ok(events.includes('sleep-1000'));
});
