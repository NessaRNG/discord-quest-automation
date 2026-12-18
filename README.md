# Discord Quest Automation

A dependency-free script that enrolls in and completes Discord quests on your own account.
It progresses video quests, keeps a heartbeat on game quests, and completes activity
achievement quests through the activity's own Discord Says backend.

**Using a user token is against the Discord Terms of Service and may get your account
restricted. Use it only on your own account, and only if you accept that risk.**

---

## Full tutorial, from zero to running

### Step 1 — Check what you need

You need one of these runtimes:

- **Node.js 18 or newer** (uses the built-in `fetch`), or
- **bun**.

Check what is installed:

```bash
node --version
# or
bun --version
```

If neither is installed:

```bash
# macOS (Homebrew)
brew install node

# Debian / Ubuntu
sudo apt update && sudo apt install nodejs npm

# Arch Linux
sudo pacman -S nodejs npm

# bun (any Linux/macOS shell)
curl -fsSL https://bun.sh/install | bash
```

There are **no npm packages to install**. Do not run `npm install` for this project.

### Step 2 — Get the code

```bash
git clone https://github.com/NessaRNG/discord-quest-automation.git
cd discord-quest-automation
```

You should now see `index.js`, `README.md`, `package.json`, `.env.example`,
`.gitignore`, and `LICENSE` in the folder.

### Step 3 — Set up the token

The script needs your **own Discord user token** (not a bot token). It resolves it in
this order:

1. `TOKEN` in the environment.
2. `TOKEN` in a `.env` file.
3. Automatic discovery from local storage on this machine.

#### Option A — Let it discover the token (recommended, no setup)

Just make sure you are logged into Discord in the desktop app or a browser on this
machine. The script scans these locations, without modifying them:

- Discord desktop (stable, PTB, Canary) on Windows, macOS, and Linux
- Chrome, Chromium, Edge, and Brave profiles
- Firefox profiles

Every candidate is checked against `GET /users/@me`; the first valid one is used.
The token value is never printed. If several accounts are signed in, discovery may
pick the wrong one — the startup line tells you which account was chosen:

```
Token source: local storage discovery
Logged in as watsson69 (id ending ...2272)
```

If that is the wrong account, use Option B or C.

#### Option B — Paste your token into a `.env` file

1. Open Discord in your browser and log in.
2. Open DevTools with `F12` or `Ctrl+Shift+I` (`Cmd+Option+I` on macOS).
3. Open the **Console** tab and run:

   ```js
   localStorage.getItem('token')
   ```

4. Copy the returned string **without the surrounding quotes**. Accounts with 2FA
   have an `mfa.` prefix; keep it.
5. Back in the project folder:

   ```bash
   cp .env.example .env
   ```

   Then open `.env` and fill in the value:

   ```
   TOKEN=your_token_here
   ```

`.env` is gitignored, so it will never be committed or pushed.

#### Option C — Pass it as an environment variable

```bash
TOKEN="your_token_here" node index.js
```

On Windows PowerShell:

```powershell
$env:TOKEN="your_token_here"
node index.js
```

### Step 4 — Do a dry run first

Before letting the script act, confirm it can see your quests. Open `index.js` and change
the config at the top:

```js
const DRY_RUN = true;
```

Then run it:

```bash
node index.js
# or: bun index.js
# or: npm start
```

Expected output (English, timestamped):

```
Token source: local storage discovery
Logged in as watsson69 (id ending ...2272)
Discord build: 697750
Found 4 active quest(s) from 90 total.
[DRY RUN] Supremacy: World War 3 [WATCH_VIDEO_ON_MOBILE]
[DRY RUN] STRANGER THAN HEAVEN Prologue Demo Trailer [WATCH_VIDEO]
Run finished.
```

Nothing was enrolled or completed in this mode.

### Step 5 — Run it for real

Set it back:

```js
const DRY_RUN = false;
```

Then:

```bash
node index.js
```

The script now enrolls in each active quest and works through all of them in parallel.
Typical output:

```
Starting Marvel Rivals New Vanguard Dracula [WATCH_VIDEO]
Starting ARK: Survival Ascended [PLAY_ON_DESKTOP]
Starting Audible's Exoplanet [ACHIEVEMENT_IN_ACTIVITY]
   ARK: Survival Ascended: 15 minute(s) left...
Completed: Audible's Exoplanet
Completed: Marvel Rivals New Vanguard Dracula
Completed: ARK: Survival Ascended
Run finished.
```

Video and game quests take real time (often 5–15 minutes each), but they run at the
same time rather than one after another. Each quest is isolated: if one fails, the
others keep going and the error includes the HTTP status and response body.

### Step 6 — Claim your rewards

Reward claiming is deliberately **off**. Discord requires an hCaptcha when a reward is
claimed, so open the Discord client, go to **Quests**, and claim each completed reward
yourself. A captcha-solver service is not included and not recommended.

### Step 7 — Optional configuration

All options are constants at the top of `index.js`:

| Constant | Default | Meaning |
| --- | --- | --- |
| `DRY_RUN` | `false` | `true` lists quests without sending any action |
| `CLAIM_REWARDS` | `false` | Keep false; enabling it will fail on hCaptcha |
| `LOOP_MINUTES` | `0` | `0` = run once and exit. A positive number repeats every N minutes |
| `MAX_QUEST_MS` | `3600000` | Maximum time spent on a single quest (one hour) |

If you want it to keep checking for new quests, set for example:

```js
const LOOP_MINUTES = 60;
```

Run it inside a terminal you leave open, or with `tmux`/`screen`. Avoid values shorter
than a typical quest run, otherwise runs can overlap.

### Step 8 — Run it on a schedule (optional)

There is deliberately **no GitHub Actions workflow**: running user-token automation in
Actions violates the GitHub Acceptable Use Policy. Use your own machine instead.

Linux cron example, every 6 hours:

```bash
crontab -e
```

Add:

```
0 */6 * * * cd /full/path/to/discord-quest-automation && /usr/bin/node index.js
```

On Windows, use Task Scheduler with the action `node.exe` and the argument `index.js`,
starting in the project folder.

### Step 9 — Update later

```bash
git pull
```

Then re-run. If Discord changed an internal API, the script prints the failed request,
HTTP status, and response body so the cause is visible.

---

## Supported quest types

| Quest task type | How it is handled |
| --- | --- |
| `WATCH_VIDEO` | Sends gradual `video-progress` updates within Discord's time window |
| `WATCH_VIDEO_ON_MOBILE` | Same, using the mobile enrollment location |
| `PLAY_ON_DESKTOP` / `PLAY_ON_XBOX` / `PLAY_ON_PLAYSTATION` | Periodic `heartbeat` until the target is reached |
| `PLAY_ACTIVITY` | Heartbeat with a `stream_key` (untested: no live sample available) |
| `ACHIEVEMENT_IN_ACTIVITY` | OAuth + activity proxy `authorize` and `progress` calls |
| `STREAM_ON_DESKTOP` | Not supported: requires a real stream in the desktop app |

## Logs

The script prints everything to the console. It removes any leftover `run.log` at
startup and at the end of a run, so repeated runs never accumulate log files.
`.env` and `*.log` are gitignored.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| `No valid Discord token found` | Log in to Discord on this machine, or set `TOKEN` manually as in Step 3B |
| `HTTP 401` / `Authentication fails` | The token expired; log in again and copy a fresh one |
| Wrong account in the startup line | Set `TOKEN` explicitly instead of using discovery |
| Many `Rate limited ... waiting` lines | Normal under heavy load; the script backs off automatically |
| `HTTP 503 Service unavailable` | Discord-side error; rerun later |
| A quest never finishes | It is capped at `MAX_QUEST_MS` and then logged as failed; check the printed HTTP body |
| `STREAM_ON_DESKTOP requires a real stream` | Expected: that type is not supported |

## Notes

- Discord changes its internal API from time to time; a future change may require a code update.
- License: MIT. See `LICENSE`.
