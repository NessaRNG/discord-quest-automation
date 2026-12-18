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
const os = require('node:os');
const { randomUUID } = require('node:crypto');

/* ------------------------- configuration ------------------------- */
const CLAIM_REWARDS = false; // Keep false: Discord requires hCaptcha to claim.
const LOOP_MINUTES = 0;      // 0 = run once and exit; >0 = repeat every N minutes.
const DRY_RUN = false;       // true = list quests without sending any action.
const MAX_QUEST_MS = 60 * 60 * 1000; // Never spend more than one hour on one quest.

const API = 'https://discord.com/api/v9';
const LOG_FILE = path.join(__dirname, 'run.log');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) discord/1.0.9236 Chrome/138.0.7204.251 ' +
  'Electron/37.6.0 Safari/537.36';
const ANDROID_UA = 'Discord-Android/316011;RNA';
const CLIENT_VERSION = '1.0.9236';

let TOKEN = '';
let buildNumber = 539951;
const launchId = randomUUID();

const baseProps = {
  os: 'Windows', browser: 'Discord Client', release_channel: 'stable',
  client_version: CLIENT_VERSION, os_version: '10.0.19045',
  os_arch: 'x64', app_arch: 'x64', system_locale: 'en-US',
  has_client_mods: false, client_launch_id: launchId,
  browser_user_agent: UA, browser_version: '37.6.0', os_sdk_version: '19045',
  native_build_number: 81687, client_event_source: null,
  launch_signature: randomUUID(), client_heartbeat_session_id: randomUUID(),
  client_app_state: 'focused',
};
const androidProps = {
  os: 'Android', browser: 'Discord Android', device: 'b0q', system_locale: 'en-US',
  has_client_mods: false, client_version: '316.11 - rn',
  release_channel: 'googleRelease', device_vendor_id: randomUUID(),
  design_id: 2, browser_user_agent: '', browser_version: '', os_version: '28',
  client_build_number: 5169, client_event_source: null,
  client_launch_id: randomUUID(), launch_signature: '1771754995045142953',
  client_app_state: 'active', client_heartbeat_session_id: randomUUID(),
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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

/* ------------------- cross-platform token discovery ------------------- */
const TOKEN_PATTERN =
  /(?:^|[^A-Za-z0-9_-])((?:mfa\.)?[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{27,})(?:[^A-Za-z0-9_-]|$)/g;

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

function storageDirectoryCandidates() {
  const home = os.homedir();
  const appdata = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localappdata = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const macSupport = path.join(home, 'Library', 'Application Support');
  const dirs = [];

  // Discord desktop clients: stable, PTB and Canary on all three platforms.
  const discordRoots = [
    path.join(appdata, 'discord'), path.join(appdata, 'discordptb'),
    path.join(appdata, 'discordcanary'),
    path.join(macSupport, 'discord'), path.join(macSupport, 'discordptb'),
    path.join(macSupport, 'discordCanary'),
    path.join(home, '.config', 'discord'), path.join(home, '.config', 'discordptb'),
    path.join(home, '.config', 'discordcanary'),
  ];
  for (const root of discordRoots) dirs.push(path.join(root, 'Local Storage', 'leveldb'));

  // Chromium-based browsers with a Discord.com local storage origin.
  const browserRoots = [
    path.join(localappdata, 'Google', 'Chrome', 'User Data'),
    path.join(localappdata, 'Microsoft', 'Edge', 'User Data'),
    path.join(localappdata, 'BraveSoftware', 'Brave-Browser', 'User Data'),
    path.join(macSupport, 'Google', 'Chrome'),
    path.join(macSupport, 'Microsoft', 'Edge'),
    path.join(macSupport, 'BraveSoftware', 'Brave-Browser'),
    path.join(home, '.config', 'google-chrome'),
    path.join(home, '.config', 'chromium'),
    path.join(home, '.config', 'microsoft-edge'),
    path.join(home, '.config', 'BraveSoftware', 'Brave-Browser'),
  ];
  for (const root of browserRoots) {
    for (const profile of expandProfiles(root)) {
      dirs.push(path.join(profile, 'Local Storage', 'leveldb'));
    }
  }

  // Firefox profile storage (sqlite files are scanned below).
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
        dirs.push(profile);
        dirs.push(path.join(profile, 'storage', 'default'));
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

function collectCandidateTokens() {
  const collected = new Set();
  for (const directory of storageDirectoryCandidates()) {
    scanDirectoryForTokens(directory, collected);
  }
  return [...collected].slice(0, 40);
}

async function validateToken(candidate) {
  if (!candidate) return false;
  try {
    const response = await fetch(`${API}/users/@me`, {
      headers: { Authorization: candidate, 'User-Agent': UA },
    });
    return response.status === 200;
  } catch (_) { return false; }
}

async function discoverToken() {
  for (const candidate of collectCandidateTokens()) {
    if (await validateToken(candidate)) return candidate;
  }
  return null;
}

async function describeAccount(token) {
  try {
    const response = await fetch(`${API}/users/@me`, {
      headers: { Authorization: token, 'User-Agent': UA },
    });
    if (!response.ok) return 'unknown account';
    const user = await response.json();
    return `${user.username} (id ending ...${String(user.id).slice(-4)})`;
  } catch (_) { return 'unknown account'; }
}

async function resolveToken() {
  if (process.env.TOKEN && await validateToken(process.env.TOKEN)) {
    return { token: process.env.TOKEN, source: 'environment' };
  }
  if (process.env.TOKEN) {
    log('TOKEN from environment failed validation; trying local storage discovery.');
  }
  const discovered = await discoverToken();
  if (discovered) return { token: discovered, source: 'local storage discovery' };
  throw new Error('No valid Discord token found. Set TOKEN or place it in .env.');
}

/* ------------------- request headers and REST helper ------------------- */
function desktopHeaders(withProps = true, withOrigin = true) {
  const headers = {
    'accept-language': 'en-US', 'User-Agent': UA,
    'x-debug-options': 'bugReporterEnabled', 'x-discord-locale': 'en-US',
    'x-discord-timezone': 'UTC', 'pragma': 'no-cache', 'priority': 'u=1, i',
    'sec-ch-ua': '"Not)A;Brand";v="8", "Chromium";v="138"',
    'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
  };
  if (withOrigin) {
    headers.origin = 'https://discord.com';
    headers.referer = 'https://discord.com/quests';
  }
  if (withProps) {
    headers['x-super-properties'] = Buffer.from(JSON.stringify({
      ...baseProps, client_build_number: buildNumber,
    })).toString('base64');
  }
  return headers;
}

function makeHeaders(isAndroid, extra = {}) {
  return {
    Authorization: TOKEN,
    accept: '*/*',
    ...(isAndroid ? {
      'User-Agent': ANDROID_UA, 'accept-language': 'en-US',
      'x-debug-options': 'bugReporterEnabled', 'x-discord-locale': 'en-US',
      'x-discord-timezone': 'UTC',
      'x-super-properties': Buffer.from(JSON.stringify(androidProps)).toString('base64'),
    } : desktopHeaders()),
    ...extra,
  };
}

async function api(method, route, body, options = {}) {
  const headers = makeHeaders(Boolean(options.android), options.headers || {});
  const init = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await fetch(API + route, init);
    if (response.status === 429) {
      const data = await response.json().catch(() => ({}));
      const wait = Math.min(60000, Math.ceil((data.retry_after || 1) * 1000) + 500);
      log(`Rate limited (${data.scope || 'global'}), waiting ${(wait / 1000).toFixed(1)}s...`);
      await sleep(wait);
      continue;
    }
    const text = await response.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (!response.ok) {
      const error = new Error(
        `${method} ${route} -> HTTP ${response.status}: ${String(text).slice(0, 300)}`
      );
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }
  throw new Error('Too many retries for ' + route);
}

async function refreshBuild() {
  try {
    const html = await (await fetch('https://discord.com/app', {
      headers: { 'User-Agent': UA },
    })).text();
    const scripts = [...html.matchAll(/\/assets\/web\.([a-f0-9]+)\.js/g)].slice(0, 4);
    for (const match of scripts) {
      const js = await (await fetch(`https://discord.com/assets/web.${match[1]}.js`, {
        headers: { 'User-Agent': UA },
      })).text();
      const found = js.match(/buildNumber["\s:]+["\s]*(\d{5,7})/);
      if (found) { buildNumber = parseInt(found[1], 10); log('Discord build:', buildNumber); return; }
    }
  } catch (_) { log('Could not refresh build number; using', buildNumber); }
}

/* ------------------- quest helpers ------------------- */
const TASK_TYPES = [
  'WATCH_VIDEO', 'PLAY_ON_DESKTOP', 'PLAY_ON_XBOX', 'PLAY_ON_PLAYSTATION',
  'STREAM_ON_DESKTOP', 'PLAY_ACTIVITY', 'WATCH_VIDEO_ON_MOBILE',
  'ACHIEVEMENT_IN_ACTIVITY',
];

function taskOf(quest) {
  const tasks = quest.config?.task_config_v2?.tasks || quest.config?.task_config?.tasks || {};
  const name = TASK_TYPES.find((task) => tasks[task] != null);
  return { name, cfg: name ? tasks[name] : null, tasks };
}
const questName = (quest) =>
  quest.config?.messages?.quest_name || quest.config?.application?.name || quest.id;
const isCompleted = (quest) => Boolean(quest.user_status?.completed_at);
const isClaimed = (quest) => Boolean(quest.user_status?.claimed_at);

function questDeadline(quest, now = Date.now()) {
  const expiry = new Date(quest.config?.expires_at).getTime();
  const cap = now + MAX_QUEST_MS;
  return Number.isFinite(expiry) ? Math.min(expiry, cap) : cap;
}

async function enroll(quest, isAndroid) {
  if (quest.user_status?.enrolled_at) return quest;
  const result = await api('POST', `/quests/${quest.id}/enroll`, {
    location: isAndroid ? 12 : 11,
    is_targeted: false,
    metadata_sealed: null,
    traffic_metadata_raw: quest.traffic_metadata_raw ?? null,
    traffic_metadata_sealed: quest.traffic_metadata_sealed ?? null,
  }, { android: isAndroid });
  quest.user_status = result;
  return quest;
}

async function doVideo(quest, needed, progress) {
  let value = progress || 0;
  const enrolledAt = new Date(quest.user_status.enrolled_at).getTime();
  if (!Number.isFinite(enrolledAt)) {
    throw new Error('Cannot progress video quest: missing or invalid enrolled_at');
  }
  const deadline = questDeadline(quest);
  const speed = 7, interval = 7000, maxFuture = 10;
  let completed = false;
  while (value < needed) {
    if (Number.isFinite(deadline) && Date.now() > deadline) {
      throw new Error('Quest expired before video progress finished');
    }
    const maxAllowed = Math.floor((Date.now() - enrolledAt) / 1000) + maxFuture;
    if (maxAllowed - value >= speed) {
      const timestamp = Math.min(needed, value + speed + Math.random());
      const result = await api('POST', `/quests/${quest.id}/video-progress`, {
        timestamp,
      });
      completed = result?.completed_at != null;
      value = timestamp;
    }
    if (completed) break;
    await sleep(interval);
  }
  if (!completed) {
    await api('POST', `/quests/${quest.id}/video-progress`, { timestamp: needed });
  }
}

async function doHeartbeat(quest, taskName, needed) {
  const deadline = questDeadline(quest);
  if (Date.now() > deadline) {
    throw new Error('Quest deadline passed before heartbeat started');
  }
  const isActivity = taskName === 'PLAY_ACTIVITY';
  const key = isActivity ? 'stream_key' : 'application_id';
  const value = isActivity ? 'call:1:1' : quest.config.application.id;
  while (true) {
    if (Date.now() > deadline) {
      throw new Error('Quest deadline passed before heartbeat completed');
    }
    const result = await api('POST', `/quests/${quest.id}/heartbeat`, {
      [key]: value, terminal: false,
    });
    quest.user_status = result;
    if (quest.user_status?.completed_at) break;
    const current = quest.user_status?.progress?.[taskName]?.value || 0;
    log(`   ${questName(quest)}: ${Math.ceil((needed - current) / 60)} minute(s) left...`);
    await sleep(20000);
  }
  await api('POST', `/quests/${quest.id}/heartbeat`, { [key]: value, terminal: true });
}

async function doAchievement(quest) {
  const appId = quest.config.application.id;
  const target = quest.config.task_config_v2.tasks.ACHIEVEMENT_IN_ACTIVITY.target;
  const query = new URLSearchParams({
    response_type: 'code', client_id: appId,
    scope: 'identify applications.commands applications.entitlements', state: '',
  });
  const auth = await api('POST', `/oauth2/authorize?${query}`, {
    permissions: '0', authorize: true, integration_type: 1,
    location_context: {
      guild_id: '10000', channel_id: '10000', channel_type: 10000,
    },
  });
  const code = auth?.location ? new URL(auth.location).searchParams.get('code') : null;
  if (!code) throw new Error('No OAuth authorization code received');

  const ticket = await api('POST', `/applications/${appId}/proxy-tickets`, {});
  const referrer = new URL(`https://${appId}.discordsays.com/`);
  referrer.searchParams.set('instance_id', 'example-cl-instance');
  referrer.searchParams.set('platform', 'desktop');
  referrer.searchParams.set('discord_proxy_ticket', ticket.ticket);

  // The activity proxy is strict about headers; keep this set minimal.
  const headers = {
    'User-Agent': UA,
    'x-super-properties': Buffer.from(JSON.stringify({
      os: 'Windows', browser: 'Discord Client', browser_user_agent: UA,
      client_build_number: buildNumber, system_locale: 'en-US',
    })).toString('base64'),
    'content-type': 'application/json', 'accept-language': 'en-US',
    'X-Auth-Token': '', 'X-Discord-Quest-ID': quest.id,
    Referer: referrer.toString(),
  };
  const authorized = await fetch(
    `https://${appId}.discordsays.com/.proxy/acf/authorize`,
    { method: 'POST', headers, body: JSON.stringify({ code }) }
  );
  const authData = await authorized.json().catch(() => ({}));
  if (!authorized.ok || !authData.token) {
    throw new Error(
      `Activity authorization failed: HTTP ${authorized.status} ` +
      JSON.stringify(authData).slice(0, 300)
    );
  }
  headers['X-Auth-Token'] = authData.token;
  const progress = await fetch(
    `https://${appId}.discordsays.com/.proxy/acf/quest/progress`,
    {
      method: 'POST', headers,
      body: JSON.stringify({ progress: target, quest_id: quest.id }),
    }
  );
  const progressData = await progress.json().catch(() => ({}));
  if (!progress.ok || progressData.status !== 'ok') {
    throw new Error(
      `Activity progress failed: HTTP ${progress.status} ` +
      JSON.stringify(progressData).slice(0, 300)
    );
  }

  const tokens = await api('GET', '/oauth2/tokens');
  const grant = tokens.find((entry) => entry.application?.id === appId);
  if (grant) await api('DELETE', `/oauth2/tokens/${grant.id}`).catch(() => {});
}

async function claim(quest) {
  if (isClaimed(quest)) return;
  const platform = quest.config?.rewards_config?.platforms?.[0];
  const result = await api('POST', `/quests/${quest.id}/claim-reward`, {
    platform, location: 11, is_targeted: false,
    metadata_raw: null, metadata_sealed: null,
    traffic_metadata_raw: quest.traffic_metadata_raw ?? null,
    traffic_metadata_sealed: quest.traffic_metadata_sealed ?? null,
  });
  quest.user_status = result;
}

/* ------------------- main run ------------------- */
async function run() {
  await refreshBuild();
  const data = await api('GET', '/quests/@me');
  if (data.quest_enrollment_blocked_until) {
    log('Quest enrollment blocked until', data.quest_enrollment_blocked_until);
  }
  const quests = data.quests || [];
  const valid = quests.filter((quest) =>
    !isCompleted(quest) && new Date(quest.config?.expires_at) > new Date()
  );
  log(`Found ${valid.length} active quest(s) from ${quests.length} total.`);

  if (!DRY_RUN) {
    await Promise.allSettled(valid.map(async (quest) => {
      const { name, cfg, tasks } = taskOf(quest);
      if (!name) { log(`Skipping ${questName(quest)}: unknown task type.`); return; }
      const isAndroid = name === 'WATCH_VIDEO_ON_MOBILE' && !tasks.WATCH_VIDEO;
      try {
        log(`Starting ${questName(quest)} [${name}]`);
        await enroll(quest, isAndroid);
        const needed = cfg?.target || 0;
        const current = quest.user_status?.progress?.[name]?.value || 0;
        switch (name) {
          case 'WATCH_VIDEO':
          case 'WATCH_VIDEO_ON_MOBILE':
            await doVideo(quest, needed, current); break;
          case 'PLAY_ON_DESKTOP':
          case 'PLAY_ON_XBOX':
          case 'PLAY_ON_PLAYSTATION':
          case 'PLAY_ACTIVITY':
            await doHeartbeat(quest, name, needed); break;
          case 'ACHIEVEMENT_IN_ACTIVITY':
            await doAchievement(quest); break;
          case 'STREAM_ON_DESKTOP':
            log('   STREAM_ON_DESKTOP requires a real stream in the desktop app.');
            return;
          default:
            log(`   Task type ${name} is not supported yet.`); return;
        }
        log(`Completed: ${questName(quest)}`);
      } catch (error) {
        log(`Failed ${questName(quest)}: ${error.message}`);
      }
    }));

    if (CLAIM_REWARDS) {
      const refreshed = await api('GET', '/quests/@me');
      const claimable = (refreshed.quests || []).filter((quest) =>
        isCompleted(quest) && !isClaimed(quest)
      );
      for (const quest of claimable) {
        try { await claim(quest); log(`Claimed: ${questName(quest)}`); }
        catch (error) { log(`Claim failed for ${questName(quest)}: ${error.message}`); }
      }
    }
  } else {
    valid.forEach((quest) => log(`[DRY RUN] ${questName(quest)} [${taskOf(quest).name}]`));
  }
  log('Run finished.');
}

if (require.main === module) (async () => {
  clearLog();
  process.on('unhandledRejection', (reason) => log('Unhandled rejection:', reason?.message || reason));
  try {
    loadEnvFile();
    const resolved = await resolveToken();
    TOKEN = resolved.token;
    log(`Token source: ${resolved.source}`);
    log(`Logged in as ${await describeAccount(TOKEN)}`);
    await run();
    if (LOOP_MINUTES > 0) {
      log(`Repeating every ${LOOP_MINUTES} minute(s). Press Ctrl+C to stop.`);
      setInterval(() => run().catch((error) => log('Loop error:', error.message)),
        LOOP_MINUTES * 60000);
    }
  } catch (error) {
    log('Startup error:', error.message);
    process.exitCode = 1;
  } finally {
    clearLog();
  }
})();

module.exports = {
  clearLog, loadEnvFile, extractTokensFromBuffer, collectCandidateTokens,
  validateToken, discoverToken, resolveToken, describeAccount, taskOf, api,
  questDeadline, doVideo, doHeartbeat, doAchievement, run,
};
