# Discord Quest Automation

A dependency-free script that automatically enrolls in and completes Discord quests
on your own account. It keeps working while you do nothing: video quests are progressed,
game quests keep a heartbeat, and activity achievement quests are completed through the
activity's own Discord Says backend.

**Using a user token is against the Discord Terms of Service and may get your account
restricted. You are responsible for what you do with this script.**

## What it supports

| Quest task type | How it is handled |
| --- | --- |
| `WATCH_VIDEO` | Sends gradual `video-progress` updates within Discord's time window |
| `WATCH_VIDEO_ON_MOBILE` | Same as above, using the mobile enrollment location |
| `PLAY_ON_DESKTOP` / `PLAY_ON_XBOX` / `PLAY_ON_PLAYSTATION` | Periodic `heartbeat` until the target is reached |
| `PLAY_ACTIVITY` | Heartbeat with a `stream_key` (untested, no live sample) |
| `ACHIEVEMENT_IN_ACTIVITY` | OAuth + activity proxy `authorize` and `progress` calls |
| `STREAM_ON_DESKTOP` | Not supported: needs a real stream in the desktop app |

Rewards are **not** claimed automatically. Discord requires an hCaptcha at claim time,
so claim them manually in the Discord client.

## Requirements

- Node.js 18 or newer (uses the built-in `fetch`), or [bun](https://bun.sh).
- No npm dependencies to install.

## Run

```bash
npm start
# or
node index.js
# or
bun index.js
```

The script prints its progress in English and removes any leftover `run.log` at startup
and at the end of a run, so repeated runs never accumulate logs.

## Token

The token is your **own Discord user token**, not a bot token. The script resolves it in
this order:

1. `TOKEN` environment variable (validated before use).
2. `.env` file with `TOKEN=...` (see `.env.example`).
3. Automatic discovery from local storage on this machine:
   - Discord desktop (stable, PTB, Canary) on Windows, macOS, and Linux
   - Chrome, Chromium, Edge, and Brave profiles
   - Firefox profiles

Candidates are deduplicated and checked against `GET /users/@me`; the first valid one wins.
The token value is never printed. If several Discord accounts are signed in on the machine,
discovery may pick a token for a different account; the startup line reports the username
and the last four digits of the account id so you can notice that. Tokens for accounts with
2FA have an `mfa.` prefix and are supported. If discovery fails, set `TOKEN` yourself: open
Discord in your browser, open DevTools, then read `localStorage.getItem('token')` from the
Console tab.

## Configuration

Edit the constants at the top of `index.js`:

- `CLAIM_REWARDS` — kept `false`; enable only if you add your own captcha solution.
- `LOOP_MINUTES` — `0` runs once and exits; a positive value repeats every N minutes.
- `DRY_RUN` — `true` lists quests without sending any action.

## Notes

- Discord changes its internal API from time to time. If a request fails, the script logs
  the HTTP status and response body so the cause is visible.
- There is deliberately no GitHub Actions workflow: running user-token automation in
  Actions violates the GitHub Acceptable Use Policy.
- License: MIT. See `LICENSE`.
