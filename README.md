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
achievement quests are completed through the activity's own Discord Says backend.

---

## ✨ Highlights

| | |
|---|---|
| 🪶 **Zero dependencies** | One `index.js`, Node 18+ or bun, nothing to install |
| 🔑 **No token pasting needed** | Auto-discovers your token from local Discord/browser storage |
| ⚡ **Parallel quests** | All active quests run at the same time, not one by one |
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
index.js   README.md   package.json   .env.example   .gitignore   LICENSE
```

---

### Step 3 — Set up the token

The script needs your **own Discord user token** — not a bot token. Resolution order:

```mermaid
flowchart LR
    A[Start] --> B{TOKEN in env / .env?}
    B -- valid --> Z[Use it]
    B -- missing or invalid --> C[Scan local storage]
    C --> D{Valid candidate?}
    D -- yes --> Z
    D -- no --> E[Error: no token found]
```

#### 🟢 Option A — Auto-discovery (recommended)

Just stay logged into Discord in the desktop app or a browser. The script reads, without
modifying:

- Discord desktop — stable, PTB, Canary on Windows, macOS, Linux
- Chrome, Chromium, Edge, Brave profiles
- Firefox profiles

Every candidate is checked against `GET /users/@me`. The token value is **never printed**.
If multiple accounts are signed in, the startup line tells you which one was chosen:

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
   ```

`.env` is gitignored — it will never be committed or pushed.

#### 🔵 Option C — Environment variable

```bash
TOKEN="your_token_here" node index.js
```

Windows PowerShell:

```powershell
$env:TOKEN="your_token_here"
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

All active quests are enrolled and processed **in parallel**:

```text
Starting Marvel Rivals New Vanguard Dracula [WATCH_VIDEO]
Starting ARK: Survival Ascended [PLAY_ON_DESKTOP]
Starting Audible's Exoplanet [ACHIEVEMENT_IN_ACTIVITY]
   ARK: Survival Ascended: 15 minute(s) left...
Completed: Audible's Exoplanet
Completed: Marvel Rivals New Vanguard Dracula
Completed: ARK: Survival Ascended
Run finished.
```

Video and game quests take real time (usually 5–15 minutes each), but they run at the same
time instead of sequentially. Each quest is isolated: a failure is logged with its HTTP
status and response body while the others keep going.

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

To keep checking for new quests:

```js
const LOOP_MINUTES = 60;
```

Leave it running in a terminal, `tmux`, or `screen`. Avoid values shorter than a normal
quest run — otherwise runs can overlap.

---

### Step 8 — Run it on a schedule (optional)

> [!IMPORTANT]
> There is deliberately **no GitHub Actions workflow**. Running user-token automation in
> Actions violates the GitHub Acceptable Use Policy. Use your own machine instead.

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
| `WATCH_VIDEO_ON_MOBILE` | ✅ | Same, with mobile enrollment location |
| `PLAY_ON_DESKTOP` | ✅ | Periodic `heartbeat` until target is reached |
| `PLAY_ON_XBOX` / `PLAY_ON_PLAYSTATION` | ⚠️ | Requires a linked console account; Discord calls `/console/start` and rejects unlinked accounts |
| `ACHIEVEMENT_IN_ACTIVITY` | ✅ | OAuth + activity proxy `authorize` / `progress` |
| `PLAY_ACTIVITY` | ⚠️ | Heartbeat with `stream_key` — untested, no live sample |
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
| `HTTP 401` / `Authentication fails` | Token expired — log in again and copy a fresh one |
| Wrong account in the startup line | Set `TOKEN` explicitly instead of using discovery |
| Many `Rate limited ... waiting` lines | Normal under load; backoff is automatic |
| `HTTP 503 Service unavailable` | Discord-side error; rerun later |
| A quest never finishes | Capped at `MAX_QUEST_MS`, then logged as failed; check the printed body |
| `STREAM_ON_DESKTOP requires a real stream` | Expected — that type is unsupported |
| `HTTP 403 Missing Permissions` on a console quest | Link your Xbox/PlayStation account in Discord → User Settings → Connections; progress must come from the real console |

---

## 📝 Notes

- Discord changes its internal API from time to time; a future change may need a code update.
- License: [MIT](LICENSE).

<div align="center">

**⭐ If this saved you time, star the repo.**

</div>
