#!/usr/bin/env node
'use strict';

/*
 * Discord Quest Automation
 * ------------------------
 * Dependency-free (Node 18+ global fetch, or bun).
 * Token is read from the TOKEN environment variable / .env, or discovered
 * from local Discord and browser storage on this machine.
 *
 * Using a user token is against the Discord Terms of Service. Use only on
 * your own account and at your own risk. Reward claiming is disabled because
 * Discord requires an hCaptcha at claim time; claim rewards manually in the
 * Discord client.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn: defaultSpawn } = require('node:child_process');

const {
  API,
  sleep,
  extractTokensFromBuffer,
  collectCandidateTokens,
  validateToken,
  discoverToken,
  resolveToken,
  describeAccount,
  findStoredSession,
  refreshBuildNumber,
  createIdentity,
  captureLiveSession,
} = require('./lib/session');
const {
  createScheduler,
  SessionInvalidatedError,
} = require('./lib/discord');
const {
  taskOf,
  questName,
  isCompleted,
  isClaimed,
  questDeadline: computeQuestDeadline,
  selectActiveQuests,
  enroll,
  doVideo: runVideoFlow,
  doHeartbeat: runHeartbeatFlow,
  doAchievement: runAchievementFlow,
  runQuests,
  CONSOLE_TASKS,
} = require('./lib/quests');

/* ------------------------- configuration ------------------------- */
const CLAIM_REWARDS = false; // Keep false: Discord requires hCaptcha to claim.
const LOOP_MINUTES = 0;      // 0 = run once and exit; >0 = repeat every N minutes.
const DRY_RUN = false;       // true = list quests without sending any action.
const MAX_QUEST_MS = 60 * 60 * 1000; // Never spend more than one hour on one quest.
const MAX_CONCURRENT_QUESTS = 2;
const ENROLL_SPACING_MS = 1000;
const DEFAULT_CDP_HOSTS = '127.0.0.1:9222,127.0.0.1:9223';

function parseHosts(value) {
  return String(value || DEFAULT_CDP_HOSTS)
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean);
}

const DAEMON_PID_FILE = path.join(__dirname, '.daemon.pid');
const DAEMON_LOG_FILE = path.join(__dirname, 'daemon.log');
const DEFAULT_DAEMON_INTERVAL_MINUTES = 30;

function parseArgs(argv = []) {
  const result = { background: false, stop: false, child: false, intervalMinutes: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--background' || arg === '-b') {
      result.background = true;
    } else if (arg === '--stop') {
      result.stop = true;
    } else if (arg === '--daemon-child') {
      result.child = true;
    } else if (arg === '--interval' || arg.startsWith('--interval=')) {
      const raw = arg === '--interval' ? argv[++i] : arg.slice('--interval='.length);
      const value = Number(raw);
      if (raw === undefined || raw === '' || !Number.isFinite(value) || value <= 0) {
        throw new Error(`Invalid --interval value: ${raw === undefined ? '(missing)' : raw}`);
      }
      result.intervalMinutes = value;
    }
  }
  return result;
}

function readDaemonPid(file = DAEMON_PID_FILE) {
  try {
    const value = parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch (_) {
    return null;
  }
}

function writeDaemonPid(file, pid) {
  fs.writeFileSync(file, String(pid));
}

function removeDaemonPid(file = DAEMON_PID_FILE) {
  try { fs.rmSync(file, { force: true }); } catch (_) { /* nothing to remove */ }
}

function isProcessRunning(pid, kill = process.kill) {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function startDaemon({
  intervalMinutes = DEFAULT_DAEMON_INTERVAL_MINUTES,
  pidFile = DAEMON_PID_FILE,
  logFile = DAEMON_LOG_FILE,
  spawn = defaultSpawn,
  execPath = process.execPath,
  scriptPath = __filename,
  isRunning = isProcessRunning,
} = {}) {
  const existing = readDaemonPid(pidFile);
  if (existing && isRunning(existing)) {
    throw new Error(`Daemon already running (pid ${existing}). Use --stop first.`);
  }
  if (existing) removeDaemonPid(pidFile);

  const out = fs.openSync(logFile, 'a');
  let child;
  try {
    child = spawn(execPath, [scriptPath, '--daemon-child', '--interval', String(intervalMinutes)], {
      detached: true,
      stdio: ['ignore', out, out],
      windowsHide: true,
    });
  } finally {
    try { fs.closeSync(out); } catch (_) { /* already closed */ }
  }
  child.unref();
  writeDaemonPid(pidFile, child.pid);
  return { pid: child.pid, logFile };
}

function stopDaemon({
  pidFile = DAEMON_PID_FILE,
  kill = process.kill,
  isRunning = isProcessRunning,
} = {}) {
  const pid = readDaemonPid(pidFile);
  if (!pid) return { stopped: false, reason: 'not running' };
  if (!isRunning(pid)) {
    removeDaemonPid(pidFile);
    return { stopped: false, reason: 'stale pid removed' };
  }
  kill(pid);
  removeDaemonPid(pidFile);
  return { stopped: true, pid };
}

async function daemonLoop({ intervalMs, pass, sleep: sleepFn = sleep, log: logFn = log }) {
  for (;;) {
    try {
      await pass();
    } catch (error) {
      logFn(`Daemon pass failed: ${error.message}`);
    }
    await sleepFn(intervalMs);
  }
}

async function runDaemonChild(intervalMinutes) {
  loadEnvFile();
  process.on('unhandledRejection', (reason) =>
    log('Unhandled rejection:', reason?.message || reason));
  await daemonLoop({
    intervalMs: intervalMinutes * 60000,
    pass: async () => {
      const rt = await initRuntime({ env: process.env });
      log(`Token source: ${rt.session.source}`);
      log(`Logged in as ${await describeAccount(TOKEN, { identity: rt.session.identity })}`);
      await run();
    },
  });
}

const LOG_FILE = path.join(__dirname, 'run.log');

let TOKEN = '';
let buildNumber = 539951;
let session = null;
let runtime = null;

const log = (...args) => console.log(new Date().toISOString(), '|', ...args);

/* ------------------- ephemeral log handling ------------------- */
function clearLog() {
  try { fs.rmSync(LOG_FILE, { force: true }); } catch (_) { /* nothing to remove */ }
}

/* ------------------- .env support (no dependency) ------------------- */
function loadEnvFile() {
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!Object.prototype.hasOwnProperty.call(process.env, key)) {
      process.env[key] = value;
    }
  }
}

/* ------------------------- runtime ------------------------- */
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

  const scheduler = createScheduler({
    getSession: () => session,
    setSession: (next) => {
      session = { ...session, ...next };
      TOKEN = session.token;
    },
    rediscoverSession: rediscoverSession ||
      (() => findStoredSession({ buildNumber, fetchImpl, log: logFn })),
    fetchImpl,
    log: logFn,
  });

  runtime = {
    session: () => session,
    scheduler,
    fetchImpl,
    log: logFn,
  };

  return {
    get session() { return session; },
    scheduler,
    buildNumber,
  };
}

async function api(method, route, body, options = {}) {
  if (!runtime || !runtime.scheduler) {
    throw new Error('Runtime not initialized');
  }
  return runtime.scheduler.request(method, route, body, options);
}

async function claim(quest) {
  if (isClaimed(quest)) return;
  const platform = quest.config?.rewards_config?.platforms?.[0];
  const result = await api('POST', `/quests/${quest.id}/claim-reward`, {
    platform,
    location: 11,
    is_targeted: false,
    metadata_raw: null,
    metadata_sealed: null,
    traffic_metadata_raw: quest.traffic_metadata_raw ?? null,
    traffic_metadata_sealed: quest.traffic_metadata_sealed ?? null,
  });
  quest.user_status = result;
}

async function run({
  dryRun = DRY_RUN,
  claimRewards = CLAIM_REWARDS,
  concurrency = MAX_CONCURRENT_QUESTS,
  now = Date.now,
  log: emit = log,
} = {}) {
  if (!runtime) throw new Error('Runtime not initialized');
  runtime.scheduler.resetRunState?.();

  const data = await api('GET', '/quests/@me');
  if (data?.quest_enrollment_blocked_until) {
    emit('Quest enrollment blocked until', data.quest_enrollment_blocked_until);
  }
  const allQuests = data?.quests || [];
  const active = selectActiveQuests(allQuests, now());
  emit(`Found ${active.length} active quest(s) from ${allQuests.length} total.`);

  if (dryRun) {
    for (const quest of active) {
      const task = taskOf(quest);
      const suffix = CONSOLE_TASKS.has(task.name) || task.taskClass === 'console'
        ? ' — skipped: requires a linked console'
        : '';
      emit(`[DRY RUN] ${questName(quest)} [${task.name || 'unknown'}]${suffix}`);
    }
    emit('Run finished.');
    return;
  }

  const ctx = {
    request: api,
    log: emit,
    sleep,
    now,
    random: Math.random,
    androidIdentity: createIdentity(
      { kind: 'android', label: 'Discord Android' },
      buildNumber
    ),
    maxQuestMs: MAX_QUEST_MS,
    enrollSpacingMs: ENROLL_SPACING_MS,
    getSession: () => session,
    activityFetch: runtime.fetchImpl,
  };

  await runQuests(active, ctx, { concurrency });

  if (claimRewards) {
    const refreshed = await api('GET', '/quests/@me');
    const claimable = (refreshed.quests || []).filter((quest) =>
      isCompleted(quest) && !isClaimed(quest));
    for (const quest of claimable) {
      try {
        await claim(quest);
        emit(`Claimed: ${questName(quest)}`);
      } catch (error) {
        emit(`Claim failed for ${questName(quest)}: ${error.message}`);
      }
    }
  }

  emit('Run finished.');
}

/* ------------------------- legacy wrappers ------------------------- */
function makeQuestContext() {
  if (!runtime) throw new Error('Runtime not initialized');
  return {
    request: api,
    log,
    sleep,
    now: Date.now,
    random: Math.random,
    androidIdentity: createIdentity(
      { kind: 'android', label: 'Discord Android' },
      buildNumber
    ),
    maxQuestMs: MAX_QUEST_MS,
    enrollSpacingMs: ENROLL_SPACING_MS,
    getSession: () => session,
    activityFetch: runtime.fetchImpl,
  };
}

function questDeadline(quest, now = Date.now()) {
  return computeQuestDeadline(quest, now, MAX_QUEST_MS);
}

async function doVideo(quest, needed, progress) {
  return runVideoFlow(quest, needed, progress, makeQuestContext());
}

async function doHeartbeat(quest, taskName, needed) {
  return runHeartbeatFlow(quest, taskName, needed, makeQuestContext());
}

async function doAchievement(quest) {
  return runAchievementFlow(quest, makeQuestContext());
}

function isSessionInvalidated(error) {
  return error instanceof SessionInvalidatedError ||
    error?.code === 'SESSION_INVALIDATED' ||
    error?.name === 'SessionInvalidatedError';
}

/* ------------------------- CLI main ------------------------- */
async function main() {
  clearLog();
  process.on('unhandledRejection', (reason) =>
    log('Unhandled rejection:', reason?.message || reason));
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.stop) {
      const result = stopDaemon();
      log(result.stopped
        ? `Stopped daemon (pid ${result.pid}).`
        : `Daemon ${result.reason}.`);
      return;
    }
    if (args.background) {
      const interval = args.intervalMinutes || DEFAULT_DAEMON_INTERVAL_MINUTES;
      const result = startDaemon({ intervalMinutes: interval });
      log(`Daemon started (pid ${result.pid}) every ${interval} minute(s). Logs: ${result.logFile}`);
      log('Stop it with: node index.js --stop');
      return;
    }
    if (args.child) {
      await runDaemonChild(args.intervalMinutes || DEFAULT_DAEMON_INTERVAL_MINUTES);
      return;
    }
    loadEnvFile();
    const rt = await initRuntime({ env: process.env });
    log(`Token source: ${rt.session.source}`);
    log(`Logged in as ${await describeAccount(TOKEN, { identity: rt.session.identity })}`);
    await run();

    if (LOOP_MINUTES > 0) {
      log(`Repeating every ${LOOP_MINUTES} minute(s). Press Ctrl+C to stop.`);
      let running = false;
      const timer = setInterval(async () => {
        if (running) return;
        running = true;
        try {
          await run();
        } catch (error) {
          if (isSessionInvalidated(error)) {
            log('Session invalidated: log in again in the Discord app or browser, then rerun.');
            process.exitCode = 1;
            clearInterval(timer);
          } else {
            log('Loop error:', error.message);
          }
        } finally {
          running = false;
        }
      }, LOOP_MINUTES * 60000);
    }
  } catch (error) {
    if (isSessionInvalidated(error)) {
      log('Session invalidated: log in again in the Discord app or browser, then rerun.');
    } else {
      log('Startup error:', error.message);
    }
    process.exitCode = 1;
  } finally {
    clearLog();
  }
}

if (require.main === module) main();

module.exports = {
  API,
  clearLog,
  loadEnvFile,
  extractTokensFromBuffer,
  collectCandidateTokens,
  validateToken,
  discoverToken,
  resolveToken,
  describeAccount,
  taskOf,
  api,
  questDeadline,
  doVideo,
  doHeartbeat,
  doAchievement,
  run,
  initRuntime,
  parseArgs,
  readDaemonPid,
  writeDaemonPid,
  removeDaemonPid,
  isProcessRunning,
  startDaemon,
  stopDaemon,
  daemonLoop,
};
