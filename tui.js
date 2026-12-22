#!/usr/bin/env node
'use strict';

/*
 * Interactive terminal UI for Discord Quest Automation.
 *   STEP 1 — gather and validate a token
 *   STEP 2 — run quests with that token
 *
 * Run: node tui.js   (or: npm run tui)
 */

const {
  captureLiveSession,
  createIdentity,
  describeAccount,
  findStoredSession,
  refreshBuildNumber,
  validateToken,
} = require('./lib/session');
const { createTui } = require('./lib/tui');
const { initRuntime, run, parseArgs } = require('./index');

const args = parseArgs(process.argv.slice(2));
const write = (text) => process.stdout.write(text);

/* Line reader that works both in an interactive terminal and with piped input. */
const queuedLines = [];
let pendingLine = null;
let inputEnded = false;
let stdinBuffer = '';

function deliver(line) {
  if (pendingLine) {
    const resolve = pendingLine;
    pendingLine = null;
    resolve(line);
  } else {
    queuedLines.push(line);
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdinBuffer += chunk;
  const parts = stdinBuffer.split(/\r?\n/);
  stdinBuffer = parts.pop();
  for (const part of parts) deliver(part);
});
process.stdin.on('end', () => {
  if (stdinBuffer.trim()) deliver(stdinBuffer);
  inputEnded = true;
  if (pendingLine) deliver('q');
});

function readLine(prompt) {
  write(prompt);
  if (queuedLines.length) return Promise.resolve(queuedLines.shift());
  if (inputEnded) return Promise.resolve('q');
  return new Promise((resolve) => { pendingLine = resolve; });
}
const tuiLog = (...parts) => console.log('   ', ...parts);

function parseHosts(value) {
  return String(value || '127.0.0.1:9222,127.0.0.1:9223')
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean);
}

async function main() {
  let buildNumber = await refreshBuildNumber({ fetchImpl: fetch, log: () => {} });

  async function liveCapture() {
    const session = await captureLiveSession({
      hosts: parseHosts(process.env.CDP_HOSTS),
      cdpUrl: process.env.CDP_URL,
      fetchImpl: fetch,
      log: tuiLog,
    });
    const valid = await validateToken(session.token, {
      identity: session.identity,
      fetchImpl: fetch,
    });
    if (!valid) throw new Error('Captured token failed validation');
    return session;
  }

  async function discover() {
    const session = await findStoredSession({
      buildNumber,
      fetchImpl: fetch,
      log: tuiLog,
    });
    if (!session) throw new Error('No valid token found in local storage');
    return { ...session, source: 'local storage discovery' };
  }

  async function paste(token) {
    const value = String(token || '').trim();
    if (!value) throw new Error('Empty token');
    /*
     * A pasted token must be used with the client type that created it.
     * Default to web (browser DevTools copy); TOKEN_CLIENT=desktop opts in to
     * a token copied from the desktop app. Never try both: a mismatched
     * identity makes Discord revoke the session.
     */
    const kind = process.env.TOKEN_CLIENT === 'desktop' ? 'desktop' : 'web';
    const origin = kind === 'desktop'
      ? { kind: 'desktop', label: 'Discord Desktop (pasted)' }
      : { kind: 'web', browser: 'Chrome', label: 'Browser (pasted)' };
    const identity = createIdentity(origin, buildNumber);
    const valid = await validateToken(value, { identity, fetchImpl: fetch });
    if (!valid) {
      throw new Error(
        'Pasted token failed validation (set TOKEN_CLIENT=desktop for a token copied from the desktop app)'
      );
    }
    return { token: value, source: 'paste', origin, identity };
  }

  async function startRun(session, dryRun) {
    await initRuntime({
      env: { ...process.env },
      fetchImpl: fetch,
      log: tuiLog,
      session,
    });
    await run({ dryRun, log: tuiLog });
  }

  const app = createTui({
    readLine,
    write,
    log: tuiLog,
    actions: {
      liveCapture,
      discover,
      paste,
      describe: async (session) =>
        describeAccount(session.token, { identity: session.identity, fetchImpl: fetch }),
      dryRun: (session) => startRun(session, true),
      runQuests: (session) => startRun(session, false),
    },
  });

  if (args.background || args.stop || args.child) {
    write('TUI mode does not accept daemon flags. Use: node index.js --background / --stop\n');
    return;
  }

  await app.start();
}

main()
  .catch((error) => {
    console.error('TUI error:', error.message);
    process.exitCode = 1;
  });
