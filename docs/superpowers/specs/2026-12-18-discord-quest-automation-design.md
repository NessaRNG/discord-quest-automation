# Discord Quest Automation — Design (short)

Date: 2026-12-18
Amended: 2026-12-18 (operator additions: ephemeral logs, English output, auto token discovery)

## Intent / why
The working script `/home/watsson/auto-quest.js` already completes all current Discord quests
(25/25 at time of writing), but it was built ad-hoc: the operator's real Discord user token is
hardcoded in source, there is no repo, no setup instructions, and no config separation. Goal:
make it safe and understandable to publish as a **public** GitHub repo, then push it.

## Goals
- Remove the hardcoded token. Prefer `TOKEN` env var; when absent, **auto-discover the token**
  from local Discord/browser storage across Windows, macOS, and Linux.
- Keep the script single-file and dependency-free (Node 18+ global `fetch`, or bun).
- All source comments, CLI output, README, and commit messages in **English**.
- Log file is **ephemeral**: any existing log is removed at startup, and the log file is deleted
  when the run finishes, so reruns never accumulate logs. Console output remains visible.
- Add `README.md` (setup, supported quest types, token discovery, ToS note),
  `.env.example`, `.gitignore`, `package.json` (`npm start`).
- Preserve the working mechanics: enroll, WATCH_VIDEO / WATCH_VIDEO_ON_MOBILE progress,
  PLAY_ON_DESKTOP / XBOX / PLAYSTATION heartbeat, ACHIEVEMENT_IN_ACTIVITY (OAuth +
  Discord Says + `quest_id` in progress body), rate-limit backoff, per-quest error isolation.
- Keep reward claiming **off** by default (Discord requires hCaptcha; manual claim).
- Commit and push to a new public repo under the authenticated `NessaRNG` account.

## Non-goals
- No reward-claim automation / captcha solver.
- No GitHub Actions scheduled runs (prohibited by GitHub AUP for user-token automation).
- No modular `src/` rewrite, no TypeScript, no test framework.
- No cross-machine token theft: discovery only reads local storage of the current machine.

## Anti-goals (what would make this a failure)
- Publishing the real token anywhere — source, README, commit history, or logs.
- Breaking the currently working quest flows while "cleaning up".
- Leaving stale log files behind after a run.
- Adding setup friction that removes the "just run it" property.

## Constraints
- `gh` is authenticated as NessaRNG with `repo` scope; no global git identity, so set
  `user.name` / `user.email` locally in the repo.
- Script must keep working with bun (available here) and Node 18+ (global fetch).
- Discord internal API can change; errors must stay visible with HTTP status + body.
- Token discovery must scan only the current user's home/profile directories, deduplicate
  candidates, and validate each candidate against `GET /users/@me` before use.

## Approaches
- **A — Single-file hardened (chosen).** One `index.js`, env-or-autodiscovered token, docs and
  config scaffolding. Keeps copy-paste simplicity and low maintenance. Accepted by operator.
- **B — Modular project.** `src/` split, TypeScript, tests, scheduled workflow. Rejected:
  loses simplicity, adds failure surface, and the scheduled-run part violates GitHub AUP.

## Decisions made here
- Repo name: `discord-quest-automation` (builder default; operator can correct).
- License: MIT, with a clear note that using user tokens is against Discord ToS and is the
  operator's own responsibility.
- No captcha/claim code at all; `CLAIM_REWARDS` stays `false` and is documented as manual.
- README documents where a user token comes from (own account DevTools → Local Storage →
  `token`) without exposing any real token value.
- Token discovery sources (all optional, best effort): Discord stable/PTB/Canary Local Storage
  LevelDB on Windows (`%APPDATA%`), macOS (`~/Library/Application Support`), Linux
  (`~/.config`); Chrome/Chromium/Edge/Brave Local Storage LevelDB; Firefox profile sqlite
  storage. Origins: discord.com, ptb.discord.com, canary.discord.com.
- Discovery validates candidates with `GET /api/v9/users/@me` and never logs the token value.

## Left to the builder
- Exact file layout, wording, and commit messages.
- Verification: syntax check, dry-run against the API, `git status` showing no secret or log,
  then commit and push.
