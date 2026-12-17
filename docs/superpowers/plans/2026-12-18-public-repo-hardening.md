# Public Repo Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the working ad-hoc Discord quest script into a safe, English, public GitHub repo with env-based/auto-discovered token, ephemeral logs, and preserved quest mechanics.

**Architecture:** Keep one dependency-free `index.js` (Node 18+ global fetch / bun). Split its internals into clearly named functions: token discovery/validation, ephemeral logging, HTTP with backoff, quest engine, and the run loop. Publish with README + `.env.example` + `.gitignore` + `package.json` + MIT license, then commit and push to a public repo under NessaRNG.

**Tech Stack:** JavaScript (CommonJS, no npm dependencies), Node 18+ or bun, git/GitHub CLI.

**Spec:** `docs/superpowers/specs/2026-12-18-discord-quest-automation-design.md`

## Global Constraints

- No real Discord token in any committed file, README, log, or commit message.
- All source comments, CLI output, README, and commit messages in English.
- Single file `index.js`, dependency-free; runs with `node index.js` (Node 18+) or `bun index.js`.
- Log file must be absent after every run (removed at startup and at finish).
- `CLAIM_REWARDS` stays `false`; no captcha solver.
- No GitHub Actions workflow.
- Token discovery reads only local storage of the current machine/user; never prints the value.

## Review Focus

- **Stale or wrong-account discovered token** → every candidate is validated with `GET /users/@me` before use; task 3 test.
- **Secret leaks through a log or README** → no token value is ever logged; `*.log` and `.env` are gitignored; task 4 test checks `git status` and log deletion.
- **Missing platform path** → discovery tolerates absent dirs/files and returns `null` without throwing; task 3 test runs it on this Linux host and confirms no crash.
- **Quest API change breaks one type** → per-quest error isolation and visible HTTP status/body; task 2 test verifies one simulated failure does not stop the rest.
- **ACHIEVEMENT_IN_ACTIVITY progress regression** → progress body must include `quest_id`; task 2 test asserts it.

---

### Task 1: Repo scaffold and git identity

**Files:**
- Create: `package.json`, `.gitignore`, `.env.example`, `LICENSE`
- Modify: git config in the new repo directory

**Interfaces:**
- Produces: a git repo at `/home/watsson/discord-quest-automation` with local `user.name`/`user.email`, and ignore rules for `.env`, `*.log`, `node_modules/`.

- [ ] **Step 1: Initialize repo and set local identity**

Run:
```bash
cd /home/watsson/discord-quest-automation
git init -b main
git config user.name "NessaRNG"
git config user.email "$(gh api user --jq .login)@users.noreply.github.com"
```
Expected: `git status` works inside the repo.

- [ ] **Step 2: Write scaffold files**

`package.json`: name `discord-quest-automation`, private false, license MIT, engines node >=18, scripts `start: node index.js`, no dependencies.
`.gitignore`: `.env`, `*.log`, `node_modules/`, `.DS_Store`.
`.env.example`: `TOKEN=` with a comment that it is optional and auto-discovery is used when empty.
`LICENSE`: MIT text, copyright NessaRNG 2026.

- [ ] **Step 3: Verify no secret in staged scaffold**

Run: `git add package.json .gitignore .env.example LICENSE && git grep -nE '[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{27,}' --cached || echo "no token found"`
Expected: `no token found`.

- [ ] **Step 4: Commit**

`git commit -m "chore: scaffold public repository"`

---

### Task 2: Port the quest engine into English `index.js`

**Files:**
- Create: `index.js`
- Source: `/home/watsson/auto-quest.js` (read-only reference)

**Interfaces:**
- Produces:
  - `log(...args)` — console-only, English, timestamped.
  - `api(method, path, body, opts)` — REST helper with 429 backoff; returns parsed JSON.
  - `taskOf(q)` → `{ name, cfg, tasks }`.
  - `enroll(q, isAndroid)`, `doVideo(q, needed, progress)`, `doHeartbeat(q, taskName, needed)`, `doAchievement(q)`, `claim(q)`.
  - `run()` — fetch quests, process valid ones in `Promise.allSettled`, optional claim phase.
  - Config constants: `CLAIM_REWARDS`, `LOOP_MINUTES`, `DRY_RUN`.

- [ ] **Step 1: Create `index.js` with English config, headers, and REST helper**

Port `makeHeaders`, `desktopHeaders`, `refreshBuild`, `api` from the reference. All comments and console strings in English. `api` must retry on 429 using `retry_after`, max 6 attempts, and throw with HTTP status + body on other errors.

- [ ] **Step 2: Port quest helpers, preserving fixed behavior**

Port `taskOf`, `enroll`, `doVideo`, `doHeartbeat`, `doAchievement`, `claim`.
`doAchievement` must POST progress with body `{ progress: target, quest_id: q.id }` and use the minimal header set that produced `200 {"status":"ok"}` in the working version.
`claim` remains unreachable while `CLAIM_REWARDS` is false.

- [ ] **Step 3: Test the mechanism against the live API in dry-run mode**

Run with `DRY_RUN=true` using a temporary copy:
```bash
sed 's/const DRY_RUN       = false;/const DRY_RUN       = true;/' index.js > /tmp/opencode/aq-plan-check.js
bun /tmp/opencode/aq-plan-check.js
```
Expected: English output, `Found N active quest(s) from M total.` with no actions sent.

- [ ] **Step 4: Test failure isolation**

Assert in code review that `Promise.allSettled` wraps `valid.map(...)` with a per-quest `try/catch` that logs `Failed <quest>: <message>` and continues.
Expected: one failing quest cannot stop the others.

- [ ] **Step 5: Commit**

`git commit -m "feat: port quest engine with English output"`

---

### Task 3: Cross-platform automatic token discovery

**Files:**
- Create/modify: `index.js`

**Interfaces:**
- Produces:
  - `validateToken(token) -> Promise<boolean>` — GET `/users/@me`, 200 means valid; never logs the token.
  - `discoverToken() -> Promise<string | null>` — ordered sources, deduplicated candidates, first valid wins.
  - `resolveToken() -> Promise<string>` — `process.env.TOKEN` first, then `discoverToken()`, throws English error if none.

- [ ] **Step 1: Implement candidate scanning**

`collectCandidates(): string[]` scans, best effort and without throwing on missing paths:
  - Discord stable/PTB/Canary Local Storage LevelDB on Windows `%APPDATA%`, macOS `~/Library/Application Support`, Linux `~/.config`.
  - Chrome/Chromium/Edge/Brave Local Storage LevelDB in their User Data / profile dirs.
  - Firefox profile `*.sqlite` files under `storage` and profile root.
  - Read each file as Buffer, scan both latin1 and utf16le decoding with regex for base64url triple-dot tokens; dedupe candidates.

- [ ] **Step 2: Implement validation and resolution**

`validateToken` calls `GET /api/v9/users/@me` with the candidate; returns true only on 200.
`discoverToken` iterates candidates, validates each, returns first valid or null.
`resolveToken` prefers `process.env.TOKEN` (validated once), then `discoverToken()`.
Never include the token value in any log or error message.

- [ ] **Step 3: Test discovery on this host**

Run: `bun -e "const m=require('./index.js'); ..."` equivalent smoke check via a temporary script that calls `discoverToken()` and prints only boolean + masked id.
Expected: finds the local Discord PTB token and validates it; prints no token value.

- [ ] **Step 4: Test env override and missing-path tolerance**

Set `TOKEN` to an invalid value and confirm `resolveToken()` falls back to discovery; temporarily point HOME at an empty dir and confirm `discoverToken()` returns `null` without throwing.

- [ ] **Step 5: Commit**

`git commit -m "feat: auto-discover Discord token across platforms"`

---

### Task 4: Ephemeral logging and documentation

**Files:**
- Create: `README.md`
- Modify: `index.js`, `.gitignore` (already includes `*.log`)

**Interfaces:**
- Produces:
  - `LOG_FILE` path constant and `clearLog()` using `fs.rmSync(path, { force: true })`.
  - `clearLog()` called once at startup and once in a `finally` block around `run()`.

- [ ] **Step 1: Implement ephemeral log handling**

Create `LOG_FILE = path.join(__dirname, 'run.log')`. Call `clearLog()` at startup and in `finally` after `run()`/`setInterval` shutdown. Console output remains; no log file survives.

- [ ] **Step 2: Test log deletion**

Create a dummy `run.log`, run `bun index.js` (or a dry-run copy), then assert `run.log` does not exist. Expected: deleted both at start and at finish.

- [ ] **Step 3: Write README in English**

Sections: what it does; supported quest task types; requirements (Node 18+/bun); setup (`npm start`); token: env var or auto-discovery with sources listed; DRY_RUN / LOOP_MINUTES / CLAIM_REWARDS; note that user-token automation violates Discord ToS and is the operator's responsibility; note rewards must be claimed manually due to hCaptcha; note no GitHub Actions by design. No real token value anywhere.

- [ ] **Step 4: Verify no secrets or logs are tracked**

Run: `git add -A && git status --short && git grep -nE '[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{27,}' --cached || echo "no token found"`
Expected: no `.env`, no `*.log`, no token match.

- [ ] **Step 5: Commit**

`git commit -m "docs: add English README and ephemeral logging"`

---

### Task 5: Verify and publish

**Files:** none (git/GitHub operations)

**Interfaces:**
- Consumes: completed repo from tasks 1–4.

- [ ] **Step 1: Final verification**

Run: `bun build index.js --target=bun --outfile=/tmp/opencode/aq-final-build.js` and a dry-run smoke test.
Expected: syntax OK, English output, `Found 0 active quest(s)` or current count, no token in output.

- [ ] **Step 2: Create public repo and push**

```bash
gh repo create discord-quest-automation --public --source=. --remote=origin --push
```
Expected: repo visible at `https://github.com/NessaRNG/discord-quest-automation`.

- [ ] **Step 3: Confirm clean state**

Run: `git status --short && gh repo view --json name,visibility,url`
Expected: clean working tree, `PUBLIC`, correct URL.
