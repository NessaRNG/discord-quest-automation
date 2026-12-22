'use strict';

/*
 * Minimal dependency-free terminal UI.
 * Step 1 gathers a Discord token, step 2 runs quests.
 * Rendering and input handling are kept separate from the real actions so
 * the flow can be tested without touching Discord.
 */

function formatAccount(account) {
  if (!account) return 'unknown account';
  if (typeof account === 'string') return account;
  const username = account.username || account.name || 'unknown';
  const id = String(account.id || '');
  const tail = id.slice(-4);
  return tail ? `${username} (...${tail})` : username;
}

function renderMenu({
  screen = 'main',
  tokenReady = false,
  account = null,
  message = '',
} = {}) {
  const lines = [
    '========================================',
    '  DISCORD QUEST AUTOMATION',
    '========================================',
    '',
    `TOKEN: ${tokenReady ? `ready — ${formatAccount(account)}` : 'not ready'}`,
  ];
  if (message) lines.push('', `> ${message}`);
  lines.push('');

  if (screen === 'gather') {
    lines.push('STEP 1 — GATHER TOKEN', '');
    lines.push('  1) Capture token from a running Discord client (CDP)');
    lines.push('  2) Discover token in local storage');
    lines.push('  3) Paste a token manually');
    lines.push('  b) Back');
  } else if (screen === 'run') {
    lines.push('STEP 2 — RUN QUESTS', '');
    lines.push('  1) Dry run (list quests only)');
    lines.push('  2) Run quests for real');
    lines.push('  b) Back');
  } else if (screen === 'paste') {
    lines.push('STEP 1 — GATHER TOKEN', '');
    lines.push('Paste your Discord user token and press Enter:');
  } else {
    lines.push('MAIN MENU', '');
    lines.push('  1) STEP 1 — Gather token');
    lines.push('  2) STEP 2 — Run quests');
    lines.push('  q) Quit');
  }

  lines.push('');
  return lines.join('\n');
}

function parseChoice(input, count) {
  const value = String(input || '').trim();
  if (!/^\d$/.test(value)) return null;
  const number = Number(value);
  return number >= 1 && number <= count ? number : null;
}

function createTui({
  readLine,
  write = () => {},
  actions = {},
  log = () => {},
} = {}) {
  let screen = 'main';
  let session = null;
  let account = null;
  let message = '';
  let running = false;

  async function gather(kind, token) {
    try {
      message = 'Working...';
      const result = kind === 'live'
        ? await actions.liveCapture()
        : kind === 'discover'
          ? await actions.discover()
          : await actions.paste(token);
      if (!result || !result.token) throw new Error('No token returned');
      session = result;
      account = actions.describe
        ? await actions.describe(session)
        : account;
      message = `Token ready (${result.source || 'unknown source'}).`;
      screen = 'main';
    } catch (error) {
      message = `Token gather failed: ${error.message}`;
      screen = 'main';
    }
  }

  async function execute(kind) {
    if (!session) {
      message = 'Gather a token first (STEP 1).';
      screen = 'main';
      return;
    }
    running = true;
    try {
      message = 'Running...';
      if (kind === 'dry') await actions.dryRun(session);
      else await actions.runQuests(session);
      message = 'Run finished.';
    } catch (error) {
      message = `Run failed: ${error.message}`;
      log(error.stack || error.message);
    } finally {
      running = false;
      screen = 'main';
    }
  }

  async function handle(input) {
    const value = String(input || '').trim();

    if (screen === 'paste') {
      await gather('paste', value);
      return true;
    }
    if (value.toLowerCase() === 'q') return false;

    if (screen === 'main') {
      const choice = parseChoice(value, 2);
      if (choice === 1) screen = 'gather';
      else if (choice === 2) screen = 'run';
      else message = 'Choose 1, 2 or q.';
      return true;
    }
    if (screen === 'gather') {
      const choice = parseChoice(value, 3);
      if (choice === 1) await gather('live');
      else if (choice === 2) await gather('discover');
      else if (choice === 3) screen = 'paste';
      else if (value.toLowerCase() === 'b') screen = 'main';
      else message = 'Choose 1, 2, 3 or b.';
      return true;
    }
    if (screen === 'run') {
      const choice = parseChoice(value, 2);
      if (choice === 1) await execute('dry');
      else if (choice === 2) await execute('real');
      else if (value.toLowerCase() === 'b') screen = 'main';
      else message = 'Choose 1, 2 or b.';
      return true;
    }
    return true;
  }

  async function start() {
    while (true) {
      write(renderMenu({ screen, tokenReady: Boolean(session), account, message }));
      const input = await readLine(running ? 'Running...\n' : '> ');
      if (!(await handle(input))) break;
    }
    write('\nBye.\n');
  }

  return { start, handle, get state() { return { screen, session, account, message }; } };
}

module.exports = {
  formatAccount,
  renderMenu,
  parseChoice,
  createTui,
};
