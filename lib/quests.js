'use strict';

/*
 * Quest flows: task selection, enrollment, video progress, heartbeats,
 * activity achievements, and bounded concurrent execution.
 *
 * All Discord and activity HTTP goes through the injected ctx so callers can
 * share one rate-limit scheduler and tests can use fakes.
 */

const TASK_TYPES = [
  'WATCH_VIDEO',
  'PLAY_ON_DESKTOP',
  'PLAY_ACTIVITY',
  'ACHIEVEMENT_IN_ACTIVITY',
  'WATCH_VIDEO_ON_MOBILE',
  'STREAM_ON_DESKTOP',
  'PLAY_ON_XBOX',
  'PLAY_ON_PLAYSTATION',
];

const CONSOLE_TASKS = new Set(['PLAY_ON_XBOX', 'PLAY_ON_PLAYSTATION']);

const TASK_CLASSES = {
  WATCH_VIDEO: 'video',
  WATCH_VIDEO_ON_MOBILE: 'video',
  PLAY_ON_DESKTOP: 'desktop',
  PLAY_ACTIVITY: 'activity',
  ACHIEVEMENT_IN_ACTIVITY: 'achievement',
  STREAM_ON_DESKTOP: 'stream',
  PLAY_ON_XBOX: 'console',
  PLAY_ON_PLAYSTATION: 'console',
};

function taskOf(quest) {
  const tasks = quest?.config?.task_config_v2?.tasks ||
    quest?.config?.task_config?.tasks ||
    {};
  let name = TASK_TYPES.find((taskName) => tasks[taskName] != null);
  let taskClass = name ? TASK_CLASSES[name] : 'unknown';

  if (!name) {
    const unrecognized = Object.keys(tasks).find((key) => tasks[key] != null);
    if (unrecognized) {
      name = unrecognized;
      taskClass = 'unsupported';
    }
  }

  const cfg = name ? tasks[name] : null;
  const applicationId = cfg?.applications?.[0]?.id ||
    quest?.config?.application?.id ||
    null;
  const target = cfg?.target || 0;

  return { name, cfg, tasks, applicationId, target, taskClass };
}

function questName(quest) {
  return quest?.config?.messages?.quest_name ||
    quest?.config?.application?.name ||
    quest?.id;
}

function isCompleted(quest) {
  return Boolean(quest?.user_status?.completed_at);
}

function isClaimed(quest) {
  return Boolean(quest?.user_status?.claimed_at);
}

function expiryMsOf(quest) {
  const raw = quest?.config?.expires_at;
  if (raw == null || raw === '') return NaN;
  return new Date(raw).getTime();
}

function questDeadline(quest, now = Date.now(), maxQuestMs = 60 * 60 * 1000) {
  const cap = now + maxQuestMs;
  const expiry = expiryMsOf(quest);
  return Number.isFinite(expiry) ? Math.min(expiry, cap) : cap;
}

function selectActiveQuests(quests, now = Date.now()) {
  return (quests || []).filter((quest) => {
    if (isCompleted(quest) || isClaimed(quest)) return false;
    const expiry = expiryMsOf(quest);
    return Number.isFinite(expiry) && expiry > now;
  });
}

/* Enroll always uses the session's own client identity. Discord revokes the
 * session when a token is used with a different client type, so a mobile
 * quest enrolls with location 12 but still the browser/desktop identity. */
async function enroll(quest, { mobile = false, ctx } = {}) {
  if (quest?.user_status?.enrolled_at) return quest;
  const result = await ctx.request(
    'POST',
    `/quests/${quest.id}/enroll`,
    {
      location: mobile ? 12 : 11,
      is_targeted: false,
      metadata_sealed: null,
      traffic_metadata_raw: quest.traffic_metadata_raw ?? null,
      traffic_metadata_sealed: quest.traffic_metadata_sealed ?? null,
    },
    {
      serialKey: 'enroll',
      spacingMs: ctx.enrollSpacingMs,
    }
  );
  quest.user_status = result;
  return quest;
}

async function doVideo(quest, needed, progress, ctx) {
  const deadline = questDeadline(quest, ctx.now(), ctx.maxQuestMs);
  const enrolledRaw = quest?.user_status?.enrolled_at;
  const enrolledAt = enrolledRaw == null || enrolledRaw === ''
    ? NaN
    : new Date(enrolledRaw).getTime();
  if (!Number.isFinite(enrolledAt)) {
    throw new Error('Cannot progress video quest: missing or invalid enrolled_at');
  }

  const speed = 7;
  const intervalMs = 7000;
  const maxFuture = 10;
  let value = progress || 0;
  let completed = false;

  while (value < needed) {
    if (ctx.now() > deadline) {
      throw new Error('Quest deadline passed before video progress finished');
    }
    const maxAllowed = Math.floor((ctx.now() - enrolledAt) / 1000) + maxFuture;
    if (maxAllowed - value >= speed) {
      const timestamp = Math.min(needed, value + speed + ctx.random());
      const result = await ctx.request(
        'POST',
        `/quests/${quest.id}/video-progress`,
        { timestamp }
      );
      quest.user_status = result;
      if (result?.completed_at != null) {
        completed = true;
        value = timestamp;
        break;
      }
      value = timestamp;
    }
    if (value < needed) await ctx.sleep(intervalMs);
  }

  if (!completed) {
    await ctx.request(
      'POST',
      `/quests/${quest.id}/video-progress`,
      { timestamp: needed }
    );
  }
}

async function doHeartbeat(quest, taskName, needed, ctx) {
  const deadline = questDeadline(quest, ctx.now(), ctx.maxQuestMs);
  if (ctx.now() > deadline) {
    throw new Error('Quest deadline passed before heartbeat started');
  }

  const isActivity = taskName === 'PLAY_ACTIVITY';
  const key = isActivity ? 'stream_key' : 'application_id';
  const value = isActivity ? 'call:1:1' : taskOf(quest).applicationId;

  for (;;) {
    if (ctx.now() > deadline) {
      throw new Error('Quest deadline passed before heartbeat completed');
    }
    const result = await ctx.request(
      'POST',
      `/quests/${quest.id}/heartbeat`,
      { [key]: value, terminal: false }
    );
    quest.user_status = result;
    if (quest.user_status?.completed_at) break;

    const current = quest.user_status?.progress?.[taskName]?.value || 0;
    ctx.log(`   ${questName(quest)}: ${Math.ceil((needed - current) / 60)} minute(s) left...`);
    await ctx.sleep(20000 + Math.floor(ctx.random() * 2000));
  }

  const terminalResult = await ctx.request(
    'POST',
    `/quests/${quest.id}/heartbeat`,
    { [key]: value, terminal: true }
  );
  quest.user_status = terminalResult;
}

const ACTIVITY_TIMEOUT_MS = 30000;

async function fetchActivityJson(ctx, url, init) {
  const timeoutMs = ctx.activityTimeoutMs ?? ACTIVITY_TIMEOUT_MS;
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`Activity request timed out after ${timeoutMs}ms: ${url}`);
      error.code = 'ETIMEDOUT';
      reject(error);
      controller.abort();
    }, timeoutMs);
  });
  const request = Promise.resolve().then(async () => {
    const response = await ctx.activityFetch(url, { ...init, signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function doAchievement(quest, ctx) {
  const task = taskOf(quest);
  const appId = task.applicationId;
  const target = task.target;
  const deadline = questDeadline(quest, ctx.now(), ctx.maxQuestMs);
  if (ctx.now() > deadline) {
    throw new Error('Quest deadline passed before achievement started');
  }

  const query = new URLSearchParams({
    response_type: 'code',
    client_id: appId,
    scope: 'identify applications.commands applications.entitlements',
    state: '',
  });
  const auth = await ctx.request('POST', `/oauth2/authorize?${query}`, {
    permissions: '0',
    authorize: true,
    integration_type: 1,
    location_context: {
      guild_id: '10000',
      channel_id: '10000',
      channel_type: 10000,
    },
  });
  const code = auth?.location
    ? new URL(auth.location).searchParams.get('code')
    : null;
  if (!code) throw new Error('No OAuth authorization code received');

  const ticket = await ctx.request('POST', `/applications/${appId}/proxy-tickets`, {});
  const referrer = new URL(`https://${appId}.discordsays.com/`);
  referrer.searchParams.set('instance_id', 'example-cl-instance');
  referrer.searchParams.set('platform', 'desktop');
  referrer.searchParams.set('discord_proxy_ticket', ticket?.ticket ?? '');

  const session = ctx.getSession();
  const identity = session?.identity || {};
  const properties = { ...(identity.properties || {}) };
  const userAgent = identity.userAgent || properties.browser_user_agent || '';
  properties.browser_user_agent = userAgent;
  if (identity.buildNumber !== undefined) {
    properties.client_build_number = identity.buildNumber;
  }
  const headers = {
    'User-Agent': userAgent,
    'x-super-properties': Buffer.from(JSON.stringify(properties)).toString('base64'),
    'content-type': 'application/json',
    'accept-language': 'en-US',
    'X-Auth-Token': '',
    'X-Discord-Quest-ID': quest.id,
    Referer: referrer.toString(),
  };

  const base = `https://${appId}.discordsays.com`;
  if (ctx.now() > deadline) {
    throw new Error('Quest deadline passed before activity authorization');
  }
  const { response: authorized, data: authData } = await fetchActivityJson(
    ctx,
    `${base}/.proxy/acf/authorize`,
    {
      method: 'POST',
      headers: { ...headers },
      body: JSON.stringify({ code }),
    }
  );
  if (!authorized.ok || !authData.token) {
    throw new Error(
      `Activity authorization failed: HTTP ${authorized.status} ` +
      JSON.stringify(authData).slice(0, 300)
    );
  }

  headers['X-Auth-Token'] = authData.token;
  if (ctx.now() > deadline) {
    throw new Error('Quest deadline passed before activity progress');
  }
  const { response: progress, data: progressData } = await fetchActivityJson(
    ctx,
    `${base}/.proxy/acf/quest/progress`,
    {
      method: 'POST',
      headers: { ...headers },
      body: JSON.stringify({ progress: target, quest_id: quest.id }),
    }
  );
  if (!progress.ok || progressData.status !== 'ok') {
    throw new Error(
      `Activity progress failed: HTTP ${progress.status} ` +
      JSON.stringify(progressData).slice(0, 300)
    );
  }

  const tokens = await ctx.request('GET', '/oauth2/tokens');
  const grant = Array.isArray(tokens)
    ? tokens.find((entry) => entry?.application?.id === appId)
    : null;
  if (grant) {
    await ctx.request('DELETE', `/oauth2/tokens/${grant.id}`).catch(() => {});
  }
}

function isSessionInvalidated(error) {
  return error?.code === 'SESSION_INVALIDATED' ||
    error?.name === 'SessionInvalidatedError';
}

async function processQuest(quest, ctx) {
  const task = taskOf(quest);
  const { name, cfg, taskClass } = task;
  const displayName = questName(quest);

  if (!name) {
    ctx.log(`Skipping ${displayName}: unknown task type.`);
    return { outcome: 'skipped', name: null, reason: 'unknown task type' };
  }

  if (CONSOLE_TASKS.has(name) || taskClass === 'console') {
    ctx.log(
      `Skipping "${displayName}" [${name}]: requires a linked console and cannot be completed by this script.`
    );
    return { outcome: 'skipped', name, reason: 'requires a linked console' };
  }

  if (name === 'STREAM_ON_DESKTOP' || taskClass === 'stream') {
    ctx.log('   STREAM_ON_DESKTOP requires a real stream in the desktop app.');
    return { outcome: 'skipped', name, reason: 'requires a real stream' };
  }

  /*
   * PLAY_ON_DESKTOP heartbeats only work with a Discord desktop-app session.
   * Discord refuses the heartbeat endpoint for a browser session with 401
   * code 40001 (the token stays valid), so skip the quest up front with a
   * clear reason and send no requests at all. PLAY_ACTIVITY also uses the
   * heartbeat route but with a voice-channel stream_key, which browser
   * sessions can send, so it is still attempted.
   */
  const sessionKind = ctx.getSession?.()?.identity?.kind;
  if (taskClass === 'desktop' && sessionKind !== 'desktop') {
    ctx.log(
      `Skipping "${displayName}" [${name}]: needs a Discord desktop-app session; the current session is a browser session. ` +
      'Log in to the Discord desktop app and capture that session (or set TOKEN_CLIENT=desktop) to run it.'
    );
    return { outcome: 'skipped', name, reason: 'requires a desktop session' };
  }

  if (taskClass === 'unsupported') {
    ctx.log(`Task type ${name} is not supported yet.`);
    return { outcome: 'skipped', name, reason: 'unsupported task type' };
  }

  try {
    ctx.log(`Starting ${displayName} [${name}]`);
    await enroll(quest, {
      mobile: name === 'WATCH_VIDEO_ON_MOBILE',
      ctx,
    });
    const needed = cfg?.target || 0;
    const current = quest.user_status?.progress?.[name]?.value || 0;

    switch (taskClass) {
      case 'video':
        await doVideo(quest, needed, current, ctx);
        break;
      case 'desktop':
      case 'activity':
        await doHeartbeat(quest, name, needed, ctx);
        break;
      case 'achievement':
        await doAchievement(quest, ctx);
        break;
      default:
        ctx.log(`Task type ${name} is not supported yet.`);
        return { outcome: 'skipped', name, reason: 'unsupported task type' };
    }

    ctx.log(`Completed: ${displayName}`);
    return { outcome: 'completed', name };
  } catch (error) {
    if (isSessionInvalidated(error)) throw error;
    ctx.log(`Failed ${displayName}: ${error.message}`);
    return { outcome: 'failed', name, reason: error.message };
  }
}

async function mapWithConcurrency(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  const concurrency = Math.max(1, limit || 1);
  const results = new Array(list.length);
  let nextIndex = 0;
  let firstError = null;

  async function runWorker() {
    for (;;) {
      if (firstError) return;
      const index = nextIndex;
      if (index >= list.length) return;
      nextIndex += 1;
      try {
        results[index] = await worker(list[index], index);
      } catch (error) {
        if (!firstError) firstError = error;
        return;
      }
    }
  }

  const workerCount = Math.min(concurrency, list.length);
  await Promise.all(
    Array.from({ length: workerCount }, () => runWorker())
  );
  if (firstError) throw firstError;
  return results;
}

async function runQuests(quests, ctx, { concurrency = 2 } = {}) {
  return mapWithConcurrency(quests, concurrency, (quest) => processQuest(quest, ctx));
}

module.exports = {
  TASK_TYPES,
  CONSOLE_TASKS,
  taskOf,
  questName,
  isCompleted,
  isClaimed,
  questDeadline,
  selectActiveQuests,
  enroll,
  doVideo,
  doHeartbeat,
  doAchievement,
  processQuest,
  mapWithConcurrency,
  runQuests,
};
