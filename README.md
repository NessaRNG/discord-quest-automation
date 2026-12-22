<div align="center">

# Discord Quest Automation

**Clone it. Run it. Let the quests finish themselves.**

[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](LICENSE)
[![Node.js ≥ 18](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![bun compatible](https://img.shields.io/badge/bun-compatible-f472b6)](https://bun.sh)
[![Dependencies: none](https://img.shields.io/badge/dependencies-none-2ea44f)](package.json)

</div>

---

> [!WARNING]
> **Using a user token is against the Discord Terms of Service and may get your account restricted.**
> Use this only on **your own account**, and only if you accept that risk.

A tiny, dependency-free script that enrolls in and completes Discord quests while you do
nothing else. Video quests get progress updates, game quests keep a heartbeat, and activity
achievement quests are completed through the activity's own Discord Says backend. Xbox and
PlayStation quests are skipped with a clear reason because they require a real linked console.

---

## ✨ Highlights

| | |
|---|---|
| 🪶 **Zero dependencies** | `index.js` + `lib/`, Node 18+ or bun, nothing to install |
| 🔑 **No token pasting needed** | Auto-discovers your token and validates it with the matching client identity |
| 🚦 **Rate-limit-aware** | One shared global/per-route gate and bounded quest concurrency (default 2) |
| 🖥️ **Console quests skipped** | Xbox/PlayStation quests are skipped with a clear reason; no requests sent |
| 🛡️ **Isolated failures** | One broken quest never stops the rest |
| 🧹 **No log clutter** | Leftover logs are removed at the start and end of every run |
| 🧾 **English output** | Clear, timestamped console messages |

---

## ⚡ Quick start

```bash
git clone https://github.com/NessaRNG/discord-quest-automation.git
cd discord-quest-automation
node index.js
```

Make sure you are logged into Discord on this machine — the script will find the token by
itself and print which account it picked.

Prefer a guided flow? Use the interactive TUI (see below).

---

## 🖥 Interactive TUI

The TUI separates the work into two steps: **first gather a token, then run quests**.
It will not let you run quests until a token has been gathered and validated.

```bash
npm run tui
# or: node tui.js
```

```text
========================================
  DISCORD QUEST AUTOMATION
========================================

TOKEN: not ready

MAIN MENU

  1) STEP 1 — Gather token
  2) STEP 2 — Run quests
  q) Quit
```

**Step 1 — Gather token** offers three sources:

1. Capture from a running Discord client via CDP
2. Discover a saved token in local browser/client storage
3. Paste a token manually

The token is validated with `GET /users/@me`, and the menu then shows the account
(`TOKEN: ready — username (...2272)`) without ever printing the token value.

**Step 2 — Run quests** offers a dry run and a real run. Console quests are skipped
with a note when they require a linked Xbox/PlayStation account.

---

## How To Use

<details>
<summary><b>📑 Step index</b> — click to expand</summary>

1. [Check what you need](#step-1--check-what-you-need)
2. [Get the code](#step-2--get-the-code)
3. [Set up the token](#step-3--set-up-the-token)
4. [Do a dry run](#step-4--do-a-dry-run-first)
5. [Run it for real](#step-5--run-it-for-real)
6. [Claim your rewards](#step-6--claim-your-rewards)
7. [Configure it](#step-7--optional-configuration)
8. [Schedule it](#step-8--run-it-on-a-schedule-optional)
9. [Update it](#step-9--update-later)

</details>

### Step 1 — Check what you need

You need **one** of these runtimes:

- **Node.js 18 or newer** (uses the built-in `fetch`)
- **[bun](https://bun.sh)**

```bash
node --version      # or: bun --version
```

If neither is installed:

<details>
<summary>Install commands by OS</summary>

```bash
# macOS (Homebrew)
brew install node

# Debian / Ubuntu
sudo apt update && sudo apt install nodejs npm

# Arch Linux
sudo pacman -S nodejs npm

# bun (Linux / macOS)
curl -fsSL https://bun.sh/install | bash
```

</details>

> **Note:** there are **no npm packages to install**. Do not run `npm install` here.

---

### Step 2 — Get the code

```bash
git clone https://github.com/NessaRNG/discord-quest-automation.git
cd discord-quest-automation
```

You should see:

```
index.js   lib/   test/   README.md   package.json   .env.example   .gitignore   LICENSE
```

---

### Step 3 — Set up the token

The script needs your **own Discord user token** — not a bot token. Resolution order:

```mermaid
flowchart LR
    A[Start] --> B{TOKEN in env / .env?}
    B -- yes --> C{Valid with matching client identity?}
    C -- yes --> Z[Use it]
    C -- no --> D[Log fallback, scan local storage]
    B -- no --> L{Debuggable Discord client?}
    L -- yes --> M{Captured session valid?}
    M -- yes --> Z
    M -- no --> D
    L -- no --> D
    D --> E[Candidates: desktop storage first, then browsers]
    E --> F{Validated with that storage's identity?}
    F -- yes --> Z
    F -- no --> G[Error: no token found]
```

A Discord token is tied to the client that created the session. The script keeps the
identity coherent: a token found in the Discord desktop app is validated and sent with
Electron desktop headers, and a token found in Chrome, Edge, Brave, or Firefox is sent with
that browser's headers. Desktop storage is checked before browsers, so when both are logged
in the desktop session is preferred.

> [!IMPORTANT]
> Always use a token with the client type that created it. Sending a browser token with
> desktop or Android properties (or a desktop token with browser properties) makes Discord
> **revoke the session**, logging the real Discord client out. The script therefore never
> probes another identity: a manual `TOKEN` defaults to `web`, and desktop tokens must set
> `TOKEN_CLIENT=desktop`. All quest requests, including `WATCH_VIDEO_ON_MOBILE` enrollment,
> use the session's own identity.

#### ⚡ Live capture (default, recommended)

If a Discord client is running with a debugging port open, the script reads the
**live** session from it instead of a stored copy: it connects to the client over the
Chrome DevTools Protocol, reloads the Discord page, and takes the token plus the exact
client headers from the first authenticated request. Because the token comes from the
running client, Discord's silent token rotation can never leave you with a stale token
and a forced re-login.

Live capture needs **Node.js 22+** (it uses the built-in `WebSocket`); everything else
still works on Node 18+.

Start the client with a debugging port first:

PowerShell:

```powershell
# Discord desktop (fully quit Discord first)
& "$env:LOCALAPPDATA\Discord\app-<version>\Discord.exe" --remote-debugging-port=9223

# Chrome (close Chrome first; uses your normal profile)
& "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222
```

Command Prompt (`cmd`):

```bat
:: Discord desktop (fully quit Discord first)
"%LOCALAPPDATA%\Discord\app-<version>\Discord.exe" --remote-debugging-port=9223

:: Chrome (close Chrome first; uses your normal profile)
"C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222
```

The script probes `127.0.0.1:9222` and `127.0.0.1:9223` and uses the first
`discord.com` page it finds. Use `CDP_URL` for a different endpoint (for example
`CDP_URL=http://127.0.0.1:9223`), `CDP_HOSTS` to probe other ports, or
`DISABLE_LIVE_CAPTURE=1` to skip live capture.

When you are done, close the client and reopen it normally so the debugging port is
not left open. Reminder: using a user token is against Discord's Terms of Service.

#### 🖥 Using the Discord client

The Discord desktop app stores its token **encrypted** on disk
(`token "dQw4w9WgXcQ:..."` in its Local Storage), so the script cannot read it by
scanning files. If you want the desktop client as your source, pick one of these:

1. **Live capture (automatic):** quit Discord, start it with
   `--remote-debugging-port=9223` as shown above, then run `node index.js`.
2. **Manual copy (no debugging port):**
   1. In Discord press `Ctrl+Shift+I` (`Cmd+Option+I` on macOS) → **Network** tab.
   2. Filter by `api`, then press `Ctrl+R` in Discord to reload it.
   3. Open any request to `discord.com/api/v9/...` → **Headers** →
      **Request Headers** and copy the `authorization` value.
   4. Put it in `.env` as `TOKEN=<value>` with `TOKEN_CLIENT=desktop`.
3. **Use Chrome instead:** stay logged into Discord in your browser. Storage
   discovery finds the browser session automatically and `node index.js` works
   with no flags.

> [!NOTE]
> Discord rotates tokens silently. A copied token can stop working later, while live
> capture always reads the current session from the running client.

#### 🟢 Option A — Storage discovery (fallback)

Just stay logged into Discord in the desktop app or a browser. The script reads, without
modifying:

- Discord desktop — stable, PTB, Canary on Windows, macOS, Linux
- Chrome, Chromium, Edge, Brave profiles
- Firefox profiles

Every candidate is checked against `GET /users/@me` using the client identity of its
storage, and the selected token is reused with that same identity. The token value is
**never printed**. If multiple accounts are signed in, the startup line tells you which
one was chosen:

```text
Token source: local storage discovery
Logged in as watsson69 (id ending ...2272)
```

If that is the wrong account, use Option B or C.

#### 🟡 Option B — Put it in `.env`

1. Open Discord in a browser and log in.
2. Press `F12` / `Ctrl+Shift+I` (`Cmd+Option+I` on macOS) → **Console**.
3. Run:

   ```js
   localStorage.getItem('token')
   ```

4. Copy the value **without the quotes**. Keep the `mfa.` prefix if you have 2FA.
5. In the project folder:

   ```bash
   cp .env.example .env
   ```

   Then edit `.env`:

   ```dotenv
   TOKEN=your_token_here
   # Optional: match where you copied the token from.
   # TOKEN_CLIENT=web       # browser DevTools token
   # TOKEN_CLIENT=desktop   # Discord desktop app token
   ```

`.env` is gitignored — it will never be committed or pushed. If `TOKEN_CLIENT` is left
unset, the script uses browser (`web`) headers. Set `TOKEN_CLIENT=desktop` only for a token
copied from the Discord desktop app; the script never tries both, because a mismatched
identity makes Discord revoke the session.

#### 🔵 Option C — Environment variable

```bash
TOKEN="your_token_here" TOKEN_CLIENT="web" node index.js
```

`TOKEN_CLIENT` is optional (`desktop` or `web`, default `web`); it must match the client
the token was copied from. A mismatched identity gets `401` and can revoke the session.

Windows PowerShell:

```powershell
$env:TOKEN="your_token_here"
$env:TOKEN_CLIENT="web"   # optional: desktop or web
node index.js
```

---

### Step 4 — Do a dry run first

Open `index.js` and flip the config at the top:

```js
const DRY_RUN = true;
```

Then run:

```bash
node index.js        # or: bun index.js, or: npm start
```

Expected output:

```text
Token source: local storage discovery
Logged in as watsson69 (id ending ...2272)
Discord build: 697750
Found 4 active quest(s) from 90 total.
[DRY RUN] Supremacy: World War 3 [WATCH_VIDEO_ON_MOBILE]
[DRY RUN] STRANGER THAN HEAVEN Prologue Demo Trailer [WATCH_VIDEO]
[DRY RUN] Rocket League [PLAY_ON_XBOX] — skipped: requires a linked console
Run finished.
```

Nothing was enrolled or completed in this mode.

---

### Step 5 — Run it for real

```js
const DRY_RUN = false;
```

```bash
node index.js
```

Active quests are processed with **bounded concurrency** (default 2 quests at a time).
Enrollments are serialized with a short spacing (`ENROLL_SPACING_MS`) so they do not burst.
All HTTP requests go through one shared scheduler: a global rate limit pauses every
request, per-route buckets back off when exhausted, and temporary server errors retry with
exponential backoff.

```text
Starting Marvel Rivals New Vanguard Dracula [WATCH_VIDEO]
Starting ARK: Survival Ascended [PLAY_ON_DESKTOP]
Starting Audible's Exoplanet [ACHIEVEMENT_IN_ACTIVITY]
   ARK: Survival Ascended: 15 minute(s) left...
Completed: Audible's Exoplanet
Completed: Marvel Rivals New Vanguard Dracula
Completed: ARK: Survival Ascended
Skipping "Rocket League" [PLAY_ON_XBOX]: requires a linked console and cannot be completed by this script.
Run finished.
```

Video and game quests take real time (usually 5–15 minutes each), and up to
`MAX_CONCURRENT_QUESTS` run at once. Each quest is isolated: a failure is logged with its
HTTP status and response body while the others keep going. Xbox and PlayStation quests are
skipped before any request is sent, with a log line explaining that they require a linked
console.

If Discord answers `401 Unauthorized`, the script tries **one** rediscovery of the session
from local storage (using the identity of the storage it finds) and retries the request.
If that does not recover — the same token was rediscovered, no stored session validates, or
the retry also returns `401` — the whole run aborts with:

```text
Session invalidated: log in again in the Discord app or browser, then rerun.
```

No further requests are sent after that. Log back into Discord in the desktop app or a
browser, then rerun the script.

The exception is a 401 whose body has code `40001` (`{"message":"Unauthorized","code":40001}`):
the token is still valid and only that action is not allowed for the session type (for
example the desktop heartbeat endpoint from a browser session), so only that quest is
reported as failed (or skipped up front) and the rest of the run continues.

---

### Step 6 — Claim your rewards

Reward claiming is deliberately **off** — Discord requires an hCaptcha at claim time.
Open the Discord client → **Quests** → claim each completed reward manually. No captcha
solver is included, and using one is not recommended.

---

### Step 7 — Optional configuration

All options live at the top of `index.js`:

| Constant | Default | What it does |
| --- | --- | --- |
| `DRY_RUN` | `false` | `true` = list quests without sending any action |
| `CLAIM_REWARDS` | `false` | Keep false; enabling it still fails on hCaptcha |
| `LOOP_MINUTES` | `0` | `0` = run once and exit; N = repeat every N minutes |
| `MAX_QUEST_MS` | `3600000` | Hard cap of one hour per quest |
| `MAX_CONCURRENT_QUESTS` | `2` | Maximum quests processed at the same time |
| `ENROLL_SPACING_MS` | `1000` | Minimum spacing between serialized enrollments |

Environment variables:

| Variable | Default | What it does |
| --- | --- | --- |
| `TOKEN` | unset | Optional manual token; otherwise discovered from local storage |
| `TOKEN_CLIENT` | `web` | `desktop` or `web` client identity for a manual `TOKEN`; must match the client that created the token. The script never probes the other identity |

To keep checking for new quests:

```js
const LOOP_MINUTES = 60;
```

Leave it running in a terminal, `tmux`, or `screen`. If a timer tick fires while the
previous run is still settling, that tick is skipped instead of overlapping it.

---

### Step 8 — Run it on a schedule (optional)

> [!IMPORTANT]
> There is deliberately **no GitHub Actions workflow**. Running user-token automation in
> Actions violates the GitHub Acceptable Use Policy. Use your own machine instead.

#### Run it in the background (built-in)

Instead of a terminal or a scheduler, the script can detach itself:

```bash
node index.js --background              # loops every 30 minutes
node index.js --background --interval 60
node index.js --stop                    # stop the daemon
```

It writes `daemon.log` next to `index.js` and keeps a `.daemon.pid` file, so it keeps
running after you close the terminal. On Windows the console window is hidden. Start
Discord with the debugging port first if you want live session capture.

Linux cron, every 6 hours:

```bash
crontab -e
```

```cron
0 */6 * * * cd /full/path/to/discord-quest-automation && /usr/bin/node index.js
```

Windows: use **Task Scheduler** with `node.exe` as the action, `index.js` as the argument,
and the project folder as the starting directory.

---

### Step 9 — Update later

```bash
git pull
```

Then run it again. If Discord changes an internal API, the failed request, HTTP status, and
response body are printed so the cause is visible.

---

## 🧭 Supported quest types

| Task type | Status | How it is handled |
| --- | --- | --- |
| `WATCH_VIDEO` | ✅ | Gradual `video-progress` inside Discord's time window |
| `WATCH_VIDEO_ON_MOBILE` | ✅ | Mobile enrollment (`location: 12`) with the session identity + the same video progress loop |
| `PLAY_ON_DESKTOP` | ✅ | Periodic `heartbeat` until target is reached — needs a Discord **desktop-app** session; with a browser token the quest is skipped with a reason and no request is sent |
| `PLAY_ON_XBOX` / `PLAY_ON_PLAYSTATION` | ⏭️ | Skipped — requires a linked console and cannot be completed by this script; no requests sent |
| `ACHIEVEMENT_IN_ACTIVITY` | ✅ | OAuth + activity proxy `authorize` / `progress` |
| `PLAY_ACTIVITY` | ⚠️ | Heartbeat with `stream_key` — desktop-session only (skipped for browser tokens); untested, no live sample |
| `STREAM_ON_DESKTOP` | ❌ | Not supported; needs a real stream in the desktop app |

---

## 🧹 Logs

Everything goes to the console. Any leftover `run.log` is removed at startup and at the end
of a run, so repeated runs never accumulate logs. Both `.env` and `*.log` are gitignored.

---

## 🛠 Troubleshooting

| Symptom | Fix |
| --- | --- |
| `No valid Discord token found` | Log into Discord on this machine, or set `TOKEN` manually (Step 3B) |
| `HTTP 401` / `Authentication fails` | The script tries one token rediscovery and retry from local storage, then aborts with `Session invalidated: log in again...`. Log in again in the Discord app or browser and rerun. For a manual token, also check `TOKEN_CLIENT` matches where it came from: a request sent with the wrong client type makes Discord revoke the session and log the browser/desktop client out. A 401 with code `40001` is different: the token is still valid, only that action is not allowed for the session type (e.g. heartbeat from a browser session), so only that quest fails |
| `needs a Discord desktop-app session` skip message | Expected with a browser token — `PLAY_ON_DESKTOP` / `PLAY_ACTIVITY` heartbeats are refused by Discord for browser sessions. To run them, log in to the Discord desktop app and use live capture or a desktop token |
| Wrong account in the startup line | Set `TOKEN` explicitly instead of using discovery |
| Many `Rate limited ... waiting` lines | Normal under load; a global limit pauses all requests and route limits back off automatically |
| `HTTP 503 Service unavailable` | Discord-side error; retried with backoff, then rerun later |
| A quest never finishes | Capped at `MAX_QUEST_MS`, then logged as failed; check the printed body |
| `STREAM_ON_DESKTOP requires a real stream` | Expected — that type is unsupported |
| `requires a linked console` skip message | Expected — Xbox/PlayStation quests need a real linked console, and the script does not attempt them |

---

## 📝 Notes

- Discord changes its internal API from time to time; a future change may need a code update.
- License: [MIT](LICENSE).

<div align="center">

**⭐ If this saved you time, star the repo.**

</div>
