# Quest Engine Reliability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the 401/429 quest-run loop with token-coherent client identities and a shared rate-limit scheduler, make desktop/mobile video quests reliable, and skip console-only quests cleanly.

**Architecture:** Split the monolith into `lib/session.js` (discovery + identities + headers), `lib/discord.js` (request scheduler + 429/401 handling), `lib/quests.js` (task selection + quest flows + bounded worker pool), and keep `index.js` as CLI/orchestrator. All I/O is injected (`fetchImpl`, `sleep`, `now`) so `node:test` runs offline.

**Tech Stack:** Node.js ≥ 18, CommonJS, built-in `fetch`/`Headers`/`Response`/`AbortController`, `node:test`, `node:assert/strict`. No dependencies.

**Spec:** `docs/superpowers/specs/2026-12-20-quest-engine-reliability-design.md`

## Global Constraints

- Zero npm dependencies; CommonJS; Node ≥ 18 built-ins only.
- Never log or include the token in errors, logs, or test output.
- Keep `index.js` top-of-file constants: `CLAIM_REWARDS = false`, `LOOP_MINUTES = 0`, `DRY_RUN = false`, `MAX_QUEST_MS = 60 * 60 * 1000`; add `MAX_CONCURRENT_QUESTS = 2`, `ENROLL_SPACING_MS = 1000`.
- Do not implement Xbox/PlayStation completion. Skip `PLAY_ON_XBOX` / `PLAY_ON_PLAYSTATION` with a log line containing `requires a linked console` and send **no** requests for those quests.
- All waits in the scheduler and quest flows use injected `sleep`/`now`; tests never hit the network or real user storage.
- Legacy exports from `index.js` remain: `clearLog`, `loadEnvFile`, `extractTokensFromBuffer`, `collectCandidateTokens`, `validateToken`, `discoverToken`, `resolveToken`, `describeAccount`, `taskOf`, `api`, `questDeadline`, `doVideo`, `doHeartbeat`, `doAchievement`, `run`.
- `package.json` gets `"test": "node --test"` and no dependencies.

## Review Focus

Each line maps to a test in the owning task:

1. **Hanging HTTP response** — a request that never resolves must time out, retry, then fail with a timeout error instead of stalling the run. (Task 2)
2. **Request waiting on a rate-limit gate when another request invalidates the session** — must reject with `SessionInvalidatedError` after waking, without issuing its fetch. (Task 2)
3. **Empty or non-JSON response bodies** — `204`/empty returns `null`; plain text returns the raw string; malformed error bodies stay in `DiscordApiError`. (Task 2)
4. **Missing / unreadable / corrupt storage entries** — discovery skips missing dirs, unreadable entries, oversized files, and files without tokens without throwing. (Task 1)
5. **Missing/invalid `expires_at` or missing `enrolled_at`** — active selection excludes invalid expiry; `questDeadline` falls back to `MAX_QUEST_MS`; video fails clearly on missing `enrolled_at` instead of looping on `NaN`. (Task 3)

---

### Task 1: Session module (discovery, identities, headers)

**Files:**
- Create: `lib/session.js`
- Create: `test/session.test.js`
- Modify: `package.json` (add `"test": "node --test"` under `scripts`)

**Interfaces:**
- Consumes: Node built-ins (`fs`, `path`, `os`, `crypto.randomUUID`), global `fetch`, `AbortController`, `Response`.
- Produces (CommonJS exports from `lib/session.js`):
  - `API = 'https://discord.com/api/v9'`, `DESKTOP_UA`, `ANDROID_UA`, `TOKEN_PATTERN`
  - `sleep(ms) -> Promise<void>`
  - `platformInfo() -> { os, osVersion, osSdkVersion, uaPlatform, secPlatform, webOsVersion }`
  - `extractTokensFromBuffer(buffer) -> Set<string>`
  - `storageDirectoryCandidates({ home = os.homedir(), env = process.env } = {}) -> Array<{ dir: string, origin: Origin }>`
  - `collectCandidateEntries({ directories = storageDirectoryCandidates() } = {}) -> Array<{ token: string, origin: Origin }>`
  - `collectCandidateTokens(options = {}) -> string[]`
  - `createDesktopIdentity(origin, buildNumber = 539951) -> Identity`
  - `createWebIdentity(origin, buildNumber = 539951) -> Identity`
  - `createAndroidIdentity(buildNumber = 539951) -> Identity`
  - `createIdentity(origin, buildNumber = 539951) -> Identity` (dispatch on `origin.kind`: `desktop` | `web` | `android`)
  - `headersFor(identity, token, { withOrigin = true, json = false, extra = {} } = {}) -> Record<string,string>`
  - `validateToken(candidate, { identity, fetchImpl = fetch, timeoutMs = 15000, retries = 1, sleep = sleep } = {}) -> Promise<boolean>`
  - `describeAccount(token, { identity, fetchImpl = fetch, timeoutMs = 12000 } = {}) -> Promise<string>`
  - `findStoredSession({ buildNumber = 539951, fetchImpl = fetch, delayMs = 0, log = () => {}, sleep = sleep } = {}) -> Promise<{ token, origin, identity } | null>`
  - `resolveToken({ env = process.env, clientIdentity = 'auto', buildNumber = 539951, fetchImpl = fetch, log = () => {}, delayMs = 120, sleep = sleep } = {}) -> Promise<{ token, source, origin, identity }>`
  - `discoverToken(options = {}) -> Promise<string | null>`
  - `refreshBuildNumber({ current = 539951, fetchImpl = fetch, timeoutMs = 10000, log = () => {} } = {}) -> Promise<number>`

  Types:
  - `Origin = { kind:'desktop', label } | { kind:'web', browser:'Chrome'|'Edge'|'Brave'|'Firefox', label } | { kind:'android', label:'Discord Android' }`
  - `Identity = { kind:'desktop'|'web'|'android', label, userAgent, properties, buildNumber }`

- [ ] **Step 1: Write failing tests in `test/session.test.js`**

Use a temp-dir helper and token helper:
```js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const session = require('../lib/session');

const tok = (p = 'A') => p.repeat(24) + '.BBBBBB.' + 'C'.repeat(27);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dqa-session-'));
const writeStorage = (dir, name, text) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
};
const winEnv = (home) => ({
  APPDATA: path.join(home, 'AppData', 'Roaming'),
  LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
});
```

Tests and assertions:
1. `extracts tokens from latin1 and utf16le buffers` — `t1 = tok('A')`, `t2 = 'mfa.' + tok('D')`; latin1 buffer `'x ' + t1 + ' y ' + t2` contains both; utf16le buffer `' ' + t1 + ' '` contains `t1`.
2. `tags desktop and browser storage origins` — create `home/AppData/Roaming/discord/Local Storage/leveldb` and `home/AppData/Local/Google/Chrome/User Data/Default/Local Storage/leveldb`; `storageDirectoryCandidates({ home, env: winEnv(home) })` contains `{ origin: { kind:'desktop', label:'Discord' } }` and `{ origin: { kind:'web', browser:'Chrome', ... } }`.
3. `collectCandidateEntries keeps desktop token first and tags origins` — write desktop token `tD` and browser token `tB`; with those dirs, `entries[0]` is `{ token: tD, origin.kind: 'desktop' }`, and `tB` has `origin.kind === 'web'`.
4. `discovery tolerates missing dirs, corrupt files, and directories named like log files` — pass `directories: [{ dir: path.join(home,'missing'), origin: ... }, { dir: badDir, origin: ... }]` where `badDir/empty.log` has text `'hello'` and `badDir/broken.log` is a directory; does not throw and returns `[]`.
5. `desktop/web identities produce coherent headers` — desktop: decoded `x-super-properties` has `browser_user_agent === headers['User-Agent']`, `client_build_number === build`, `headers.origin === 'https://discord.com'`, `content-type` present when `json: true`. Firefox web: UA matches `/Firefox\/141\.0/`, `sec-ch-ua` and `sec-ch-ua-platform` are `undefined`, properties `browser === 'Firefox'`, `browser_user_agent === UA`. Android: UA `'Discord-Android/316011;RNA'`, props `os === 'Android'`, no `origin`/`sec-ch-ua`.
6. `validateToken uses the supplied identity headers without origin` — fake fetch asserts `init.headers['User-Agent']` matches identity, `init.headers.origin === undefined`, returns `new Response('{}', { status: 200 })`; result `true`. Also `401` returns `false`.
7. `resolveToken trims env token and honors clientIdentity` — env `{ TOKEN: '  ' + tok() + '  ' }`, `clientIdentity: 'web'`, fake fetch returns 200; assert `Authorization === tok()` (trimmed), fetch called once, `identity.kind === 'web'`, `source === 'environment'`.
8. `resolveToken with env token auto tries desktop then web` — fake fetch returns 401 when UA includes `Electron` and 200 otherwise; assert two calls, `identity.kind === 'web'`.
9. `resolveToken falls back to storage and prefers desktop origin` — env token invalid; temp storage has `tD` and `tB`; fake fetch returns 200 only for `(auth===tD && UA includes Electron)` or `(auth===tB && UA includes Chrome)`; `resolveToken` returns `token: tD`, `source: 'local storage discovery'`, `origin.kind: 'desktop'`, `identity.kind: 'desktop'`. Use `delayMs: 0`, fake `sleep: async () => {}`.
10. `resolveToken error and logs never contain the token` — all candidates rejected; `assert.rejects(..., /No valid Discord token found/)` and error message plus captured logs do not include `tok()`.
11. `describeAccount formats username and hides token` — fake `/users/@me` returns `{ username:'tester', id:'123456789' }`; result `'tester (id ending ...6789)'`, no token substring.
12. `findStoredSession returns null when no candidate validates` — fake fetch always 401 with storage entries; returns `null`.
13. `refreshBuildNumber parses build from script asset and falls back on errors` — fake fetch returns HTML containing `/assets/web.abcdef12.js` then JS `buildNumber:"612123"`; result `612123`. Throwing fetch returns passed `current` (e.g. `42`).

- [ ] **Step 2: Run tests, verify failure**

Run: `node --test test/session.test.js`
Expected: FAIL with `Cannot find module '../lib/session'`.

- [ ] **Step 3: Implement `lib/session.js`**

Requirements pinned by tests:
- Preserve existing storage roots (Discord stable/PTB/Canary on win/mac/linux; Chrome/Edge/Brave profiles; Firefox profiles) and scanning filters (`/\.(log|ldb|sqlite|sqlite3)$/`, max 32 MB, depth 2, `latin1` + `utf16le`).
- `storageDirectoryCandidates` returns entries `{ dir, origin }`, desktop roots first. Desktop origin `{ kind:'desktop', label }`; browser origin `{ kind:'web', browser, label }` where label includes profile name, browser is `Chrome`/`Edge`/`Brave`/`Firefox`.
- `collectCandidateEntries` dedupes tokens preserving the first origin seen and caps at 40 entries. Skip `null`/empty tokens.
- `createWebIdentity`: Firefox UA `Mozilla/5.0 (${uaPlatform}; rv:141.0) Gecko/20100101 Firefox/141.0`; Edge UA Chrome/138.0.0.0 + `Edg/138.0.0.0`; Chrome/Brave UA Chrome/138.0.0.0. Web properties: `os`, `browser` (`Firefox`/`Edge`/`Chrome`), `device:''`, `system_locale:'en-US'`, `browser_user_agent: userAgent`, `browser_version`, `os_version`, `referrer:''`, `referring_domain:''`, `search_engine:''`, `referrer_current:''`, `referring_domain_current:''`, `release_channel:'stable'`, `client_build_number: buildNumber`, `client_event_source:null`.
- `createDesktopIdentity` keeps existing Electron UA (`discord/1.0.9236`, `Electron/37.6.0`) and base props from `index.js` with `client_build_number: buildNumber`.
- `createAndroidIdentity` keeps existing `ANDROID_UA` and android props (`os:'Android'`, `browser:'Discord Android'`, etc.).
- `headersFor`: desktop adds Chromium `sec-ch-ua*`; web Firefox omits them, Edge/Chrome add corresponding `sec-ch-ua` and platform; Android adds only auth/accept/locale/debug/timezone/super-properties (+ `content-type` when `json`), never `origin`/`referer`/`sec-ch-ua*`. `withOrigin:true` adds `origin: 'https://discord.com'`, `referer: 'https://discord.com/quests'` for desktop/web. `extra` overrides last.
- `validateToken` uses `headersFor(identity, candidate, { withOrigin: false })` and `GET ${API}/users/@me` with AbortController timeout. Default identity = desktop. On 429 with retries left, read `retry_after` and `await sleep(Math.min(15000, Math.ceil(retry_after*1000)+250))`; network/timeout errors consume one retry with `await sleep(250)`. Only `200` is valid.
- `describeAccount` uses identity headers, timeout, returns `'unknown account'` on non-OK/error, and formats `${username} (id ending ...${String(id).slice(-4)})`.
- `findStoredSession`: iterate entries, validate each with its origin identity; between failed candidates call `await sleep(delayMs)` when `delayMs > 0`; return `{ token, origin, identity }` for first valid, else `null`.
- `resolveToken`: trim env `TOKEN`; supported `clientIdentity` values `'desktop'|'web'`; anything else = auto. With env token: try matching kind(s) (auto → desktop then web), validate each with that identity; return `{ token, source:'environment', origin: { kind, label }, identity }` (labels `'Discord Desktop (env token)'` / `'Browser (env token)'`); on failure log `'TOKEN from environment failed validation; trying local storage discovery.'` then fall back to `findStoredSession` and return `{ ...found, source:'local storage discovery' }`. Throw `new Error('No valid Discord token found. Set TOKEN or place it in .env.')` if nothing.
- `discoverToken(options)` returns token or `null` via storage entries (no source field needed).
- `refreshBuildNumber`: fetch `https://discord.com/app` with `User-Agent: DESKTOP_UA`; take first 4 `/assets/web.<hex>.js` matches; fetch each asset; match `/buildNumber["\s:]+["\s]*(\d{5,7})/`; return parsed int and log `Discord build: ${build}`; on any failure/empty log `Could not refresh build number; using ${current}` and return `current`.

- [ ] **Step 4: Run tests, verify pass**

Run: `node --test test/session.test.js`
Expected: all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/session.js test/session.test.js package.json
git commit -m "feat: add session identity and token discovery module"
```

---

### Task 2: Shared request scheduler and 401 recovery

**Files:**
- Create: `lib/discord.js`
- Create: `test/discord.test.js`

**Interfaces:**
- Consumes: `headersFor` from `./session`.
- Produces (exports from `lib/discord.js`):
  - `class DiscordApiError extends Error` — constructor takes `{ method, route, status, body, data, retryAfter = null, global = false, message }`; sets `name = 'DiscordApiError'`, `method`, `route`, `status`, `body` (raw text), `data` (parsed JSON or raw text), `retryAfter`, `global`; default `message = \`${method} ${route} -> HTTP ${status}: ${String(body).slice(0, 300)}\``.
  - `class SessionInvalidatedError extends Error` — `name = 'SessionInvalidatedError'`, `code = 'SESSION_INVALIDATED'`, default message `'Discord session was invalidated (HTTP 401). Log in again in the Discord app or browser, then rerun.'`.
  - `normalizeRoute(method, route) -> string` — uppercase method + path without query, every 17–20 digit snowflake replaced with `:id`.
  - `createScheduler({ getSession, setSession, rediscoverSession, fetchImpl = fetch, now = Date.now, sleep = defaultSleep, log = () => {}, maxRetries = 6, baseBackoffMs = 1000, maxBackoffMs = 60000, requestTimeoutMs = 30000, rateLimitMarginMs = 500 } = {}) -> { request }`
  - `request(method, route, body, { identity, headers = {}, withOrigin = true, serialKey, spacingMs = 0 } = {}) -> Promise<unknown>`; body `undefined` means no body/content-type; body defined is JSON-stringified.

- [ ] **Step 1: Write failing tests in `test/discord.test.js`**

Helpers:
```js
const test = require('node:test');
const assert = require('node:assert/strict');
const { createScheduler, DiscordApiError, SessionInvalidatedError, normalizeRoute } = require('../lib/discord');
const { createDesktopIdentity } = require('../lib/session');
const identity = createDesktopIdentity({ kind: 'desktop', label: 'Discord' }, 555555);
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
const tick = () => new Promise((r) => setImmediate(r));
function autoClock() {
  let t = 0; const sleeps = [];
  return { now: () => t, sleeps, sleep: async (ms) => { sleeps.push(ms); t += ms; } };
}
function manualClock() {
  let t = 0; const pending = []; const sleeps = [];
  return {
    now: () => t, sleeps,
    sleep: (ms) => { sleeps.push(ms); return new Promise((resolve) => pending.push({ ms, resolve })); },
    flushAll: () => { const batch = pending.splice(0); const max = Math.max(0, ...batch.map((p) => p.ms)); t += max; batch.forEach((p) => p.resolve()); },
    advance: (ms) => { t += ms; },
  };
}
function sessionFixture(token = 'old') {
  const state = { current: { token, identity } };
  const calls = { setSession: 0 };
  return {
    calls,
    get token() { return state.current.token; },
    getSession: () => state.current,
    setSession: (next) => { calls.setSession++; state.current = { ...state.current, ...next }; },
  };
}
```

Tests (exact names/assertions):
1. `normalizeRoute replaces snowflakes and strips query` — `normalizeRoute('post','/quests/123456789012345678/enroll?x=1') === 'POST /quests/:id/enroll'`.
2. `global 429 pauses all concurrent callers until retry_after` — manual clock; session fixture 'tok'; fetch records `{ url, at: clock.now() }`; call #1 returns `json({ message:'rate limited', retry_after: 2, global: true }, 429)`, later calls return `json({ ok: true })`. Start `pA = request('GET','/a')`; `await tick()` twice; start `pB = request('GET','/b')`; `await tick()` twice. Assert `calls.length === 1`, logs include `Rate limited (global), waiting 2.5s...`. Then `clock.flushAll(); await tick(); await tick();` and `await Promise.all([pA,pB])`. Assert calls at/after first still happened; both requests see call time `>= 2500`; both resolve `{ ok: true }`.
3. `route 429 waits retry_after with margin and retries` — auto clock; fetch #1 `json({ retry_after: 1.5, global: false }, 429)`, #2 `json({ ok: true })`; response resolves; logs include `Rate limited (route), waiting 2.0s...`; `clock.sleeps` includes `2000`; second call at `2000`.
4. `exhausted bucket holds next request until reset` — auto clock; fetch #1 `json({}, 200, { 'x-ratelimit-remaining':'0', 'x-ratelimit-reset-after':'3' })`, #2 `json({ ok: true })`; `request('GET','/quests/123456789012345678')` then `request('GET','/quests/987654321098765432')`; assert second fetch occurred at `now() >= 3000` and `clock.sleeps` includes `3000`.
5. `5xx retries with exponential backoff up to maxRetries` — auto clock, `maxRetries: 2`, `baseBackoffMs: 100`, fetch always `new Response('boom', { status: 500 })`; rejects with `DiscordApiError` where `status===500` and message includes `HTTP 500: boom`; fetch called 3 times; `clock.sleeps` deep-equals `[100, 200]`.
6. `empty and non-JSON responses` — fake fetch returns `new Response(null, { status: 204 })` then `new Response('plain', { status: 200 })` then `new Response('not json', { status: 400 })`; first returns `null`; second returns `'plain'`; third rejects with `DiscordApiError` whose `data === 'not json'` and message includes `HTTP 400: not json`.
7. `hanging response times out and fails` — fake fetch `(url, init) => new Promise((_, reject) => { init.signal.addEventListener('abort', () => reject(new DOMException('Aborted','AbortError'))); })`; scheduler `requestTimeoutMs: 10`, `maxRetries: 1`, `baseBackoffMs: 0`; rejects `/Request timed out after 10ms/`; fetch called 2 times (initial + one retry).
8. `401 rediscovers once with a new token and retries` — session 'old'; rediscover returns `{ token:'new', identity, origin:{kind:'desktop',label:'Discord'} }`; fetch returns 401 for auth `'old'`, `json({ ok:true })` otherwise; result `{ ok:true }`; rediscover called once; `sessionFixture.token === 'new'`; fetch calls 2.
9. `401 with same rediscovered token aborts and blocks further requests` — rediscover returns `{ token:'old', identity }`; fetch 401; rejects `SessionInvalidatedError`; fetch count 1; second `request('GET','/quests/@me')` rejects `SessionInvalidatedError` with fetch count still 1.
10. `401 without rediscover callback invalidates immediately` — scheduler without `rediscoverSession`; fetch 401 once; rejects `SessionInvalidatedError`; fetch count 1.
11. `concurrent 401s share one rediscovery` — deferred rediscover promise (`let resolveRediscover; const p = new Promise(r => resolveRediscover = r);`), `rediscoverCalls` counter; start two requests; tick; fetch calls 2 (both old auth 401); assert `rediscoverCalls === 1`; `resolveRediscover({ token:'new', identity })`; tick; both retry with `'new'` and get `{ ok:true }`; total fetch calls 4; both resolve.
12. `401 after a successful recovery invalidates` — rediscover returns `'new'`; fetch returns 401 for every auth; first request rejects `SessionInvalidatedError`; fetch calls 2 (old then new); rediscover called once; a fresh request rejects immediately with no new fetch.
13. `request queued on a bucket gate rejects without fetching when session is invalidated` — manual clock; fetch routes: `/quests/*` first returns 200 with `x-ratelimit-remaining:'0'`, `x-ratelimit-reset-after:'5'`, then `json({ ok:true })`; `/users/@me` returns 401; rediscover returns same token 'old'. Prime bucket with `request('GET','/quests/111111111111111111')`; start `waiting = request('GET','/quests/222222222222222222')`; tick until it is sleeping (`clock.sleeps` includes `5000`); assert fetch calls for `/quests/*` still 1. Then `await assert.rejects(request('GET','/users/@me'), SessionInvalidatedError)`; still only 1 `/quests/*` fetch. `clock.flushAll()`; `await assert.rejects(waiting, SessionInvalidatedError)`; still only 1 `/quests/*` fetch.
14. `serialKey serializes enrollments and applies spacing` — auto clock; fetch resolves first request only when `releaseFirst()` called after we assert only one started; second resolves immediately `json({ ok:2 })`. Start two `request('POST','/quests/<id>/enroll', body, { serialKey:'enroll', spacingMs:1000 })`; tick twice; assert only 1 fetch started; release; await both; event log is `start1, end1, start2, end2`; `clock.sleeps` includes `1000`.

- [ ] **Step 2: Run tests, verify failure**

Run: `node --test test/discord.test.js`
Expected: FAIL with `Cannot find module '../lib/discord'`.

- [ ] **Step 3: Implement `lib/discord.js`**

Pinned scheduler behavior:
- Each `request` loop:
  1. If `invalidatedError` set → throw it.
  2. `await waitForSlot(routeKey)` where `routeKey = normalizeRoute(method, route)`; loop checks `invalidatedError` before/after sleep; waits max of `globalUntil - now()` and bucket `resetAt - now()` when `bucket.remaining === 0`; clears bucket exhaustion once reset passed.
  3. Build headers with `headersFor(identityOverride || getSession().identity, getSession().token, { withOrigin, json: body !== undefined, extra: options.headers })`, then force `headers.Authorization = getSession().token` so `options.headers` cannot override the token.
  4. Fetch with per-attempt AbortController timeout `requestTimeoutMs`; timeout rejects with `Error('Request timed out after ${requestTimeoutMs}ms: ${method} ${route}')` and `code = 'ETIMEDOUT'` **before** aborting the controller so the timeout message wins; clear timer in `finally`.
  5. Read `rawText = await response.text()`, update bucket from headers (`x-ratelimit-remaining`, `x-ratelimit-reset-after`: set `remaining`, and when `0` set `resetAt = now() + ceil(resetAfter*1000)`; otherwise `resetAt = 0`).
  6. `401`: `await handleUnauthorized(epochAtStart, sessionRetries)`; on success `sessionRetries += 1; continue;`. `epochAtStart = sessionEpoch` captured before fetch.
  7. `429`: parse JSON if possible; `isGlobal = data?.global === true || data?.scope === 'global' || headers.get('x-ratelimit-global') === 'true'`; `retryAfter = Number(data?.retry_after ?? headers.get('retry-after') ?? headers.get('x-ratelimit-reset-after') ?? 1)`; `waitMs = Math.max(0, Math.ceil(retryAfter * 1000)) + rateLimitMarginMs`; log `Rate limited (${isGlobal ? 'global' : 'route'}), waiting ${(waitMs / 1000).toFixed(1)}s...`; if `isGlobal` set `globalUntil = Math.max(globalUntil, now() + waitMs)` else set bucket `{ remaining: 0, resetAt: now() + waitMs }`. If `retryCount >= maxRetries` throw `DiscordApiError` with `message = 'Too many retries for ${method} ${route} (HTTP 429)'`; else `retryCount += 1; continue;` (next loop waits via gate).
  8. Network errors / timeouts / `status >= 500`: if `retryCount >= maxRetries` throw (5xx as `DiscordApiError`, network/timeout rethrow last error); else `await sleep(Math.min(maxBackoffMs, baseBackoffMs * 2 ** retryCount)); retryCount += 1; continue;`.
  9. Other non-OK: parse data (JSON or raw string) and throw `DiscordApiError`.
  10. OK: return `rawText ? (JSON.parse if valid, else rawText) : null`.
- 401 state machine: scheduler-local `sessionEpoch = 0`, `invalidatedError = null`, `recoveryState = 'idle' | 'pending' | 'done'`, `recoveryPromise = null`.
  - If `sessionEpoch !== epochAtStart`: session was already swapped by another caller → retry once if `sessionRetries < 1`, else invalidate.
  - If `sessionRetries >= 1` or `recoveryState === 'done'`: set `invalidatedError = new SessionInvalidatedError()` and throw.
  - If `recoveryState === 'pending'`: await `recoveryPromise`; if resolved `true` return retry (else throw invalidated).
  - If `recoveryState === 'idle'`: set `'pending'`; call `rediscoverSession()` catching errors → `null`; success only if `next?.token && next.token !== getSession().token`; on success call `setSession(next)` and `sessionEpoch += 1`, return `true`; otherwise set `invalidatedError` and return `false`. Set `recoveryState = 'done'` in all completion paths.
  - `sessionRetries` is per-request.
- Serialization: `serialKey` queues through a per-key promise chain; first request starts immediately; each later call waits until `lastFinishedAt + spacingMs - now()` if positive using injected `sleep`, then runs; update `lastFinishedAt = now()` in `finally`; a failed task does not poison the chain.
- Default `sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))`; do not use un-injected timers for retry/gate waits (timeout uses real `setTimeout` via AbortController).

- [ ] **Step 4: Run tests, verify pass**

Run: `node --test test/discord.test.js`
Expected: all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/discord.js test/discord.test.js
git commit -m "feat: add shared rate-limit scheduler and 401 recovery"
```

---

### Task 3: Quest flows and bounded concurrent runner

**Files:**
- Create: `lib/quests.js`
- Create: `test/quests.test.js`

**Interfaces:**
- Consumes: no module imports (duck-typed `ctx`); tests may use session fixtures.
- Produces (exports from `lib/quests.js`):
  - `TASK_TYPES` (priority array: `['WATCH_VIDEO','PLAY_ON_DESKTOP','PLAY_ACTIVITY','ACHIEVEMENT_IN_ACTIVITY','WATCH_VIDEO_ON_MOBILE','STREAM_ON_DESKTOP','PLAY_ON_XBOX','PLAY_ON_PLAYSTATION']`)
  - `CONSOLE_TASKS = new Set(['PLAY_ON_XBOX','PLAY_ON_PLAYSTATION'])`
  - `taskOf(quest) -> { name, cfg, tasks, applicationId, target, taskClass }` where `taskClass` is `'video' | 'desktop' | 'activity' | 'achievement' | 'console' | 'stream' | 'unsupported' | 'unknown'`
  - `questName(quest) -> string`, `isCompleted(quest) -> boolean`, `isClaimed(quest) -> boolean`
  - `questDeadline(quest, now = Date.now(), maxQuestMs = 60 * 60 * 1000) -> number`
  - `selectActiveQuests(quests, now = Date.now()) -> quest[]`
  - `enroll(quest, { mobile = false, ctx }) -> Promise<quest>`
  - `doVideo(quest, needed, progress, ctx) -> Promise<void>`
  - `doHeartbeat(quest, taskName, needed, ctx) -> Promise<void>`
  - `doAchievement(quest, ctx) -> Promise<void>`
  - `processQuest(quest, ctx) -> Promise<{ outcome: 'completed'|'skipped'|'failed', name: string|null, reason?: string }>`
  - `mapWithConcurrency(items, limit, worker) -> Promise<Array<result>>` (stops dispatching on first throw, waits for started workers, rethrows first error)
  - `runQuests(quests, ctx, { concurrency = 2 } = {}) -> Promise<Array<result>>`

  `ctx` fields used: `request(method, route, body, options)`, `log(...args)`, `sleep(ms)`, `now()`, `random()`, `androidIdentity`, `maxQuestMs`, `enrollSpacingMs`, `getSession() -> { token, identity }`, `activityFetch(url, init)`.

- [ ] **Step 1: Write failing tests in `test/quests.test.js`**

Helpers:
```js
const test = require('node:test');
const assert = require('node:assert/strict');
const quests = require('../lib/quests');
const { SessionInvalidatedError } = require('../lib/discord');

function makeCtx(overrides = {}) {
  const calls = []; const logs = [];
  let t = overrides.startTime ?? 1_000_000;
  const ctx = {
    request: async (method, route, body, options = {}) => {
      calls.push({ method, route, body, options });
      return overrides.respond ? overrides.respond(method, route, body, options, calls) : {};
    },
    log: (...args) => logs.push(args.join(' ')),
    sleep: async (ms) => { t += ms; },
    now: () => t,
    random: () => 0,
    androidIdentity: { kind: 'android', label: 'Discord Android', userAgent: 'Discord-Android/316011;RNA', properties: { os: 'Android' }, buildNumber: 555555 },
    maxQuestMs: 3_600_000,
    enrollSpacingMs: 1000,
    getSession: () => ({ token: 'tok', identity: { kind: 'desktop', label: 'Discord', userAgent: 'UA', properties: {} } }),
    activityFetch: async () => { throw new Error('unexpected activity fetch'); },
  };
  Object.assign(ctx, overrides.ctx || {});
  return { ctx, calls, logs, setNow: (v) => { t = v; }, getNow: () => t };
}

function quest(overrides = {}) {
  const base = {
    id: '123456789012345678',
    config: {
      messages: { quest_name: 'Demo Quest' },
      application: { id: '999999999999999999', name: 'Demo App' },
      expires_at: new Date(9_000_000_000_000).toISOString(),
      task_config_v2: { tasks: { WATCH_VIDEO: { type: 'WATCH_VIDEO', target: 60, applications: [{ id: '888888888888888888' }] } } },
    },
    user_status: null,
  };
  const merged = { ...base, ...overrides };
  merged.config = { ...base.config, ...(overrides.config || {}) };
  return merged;
}
```

Tests:
1. `taskOf reads v2 config, prefers desktop over console, detects console` — quest with tasks `PLAY_ON_XBOX` (`applications:[{id:'xb'}]`, target 60) and `PLAY_ON_DESKTOP` (`applications:[{id:'desk'}]`, target 30) returns `name:'PLAY_ON_DESKTOP'`, `applicationId:'desk'`, `target:30`, `taskClass:'desktop'`. Only `PLAY_ON_XBOX` → `name:'PLAY_ON_XBOX'`, `taskClass:'console'`. Only `WATCH_VIDEO_ON_MOBILE` → `taskClass:'video'`. Both `WATCH_VIDEO` and `WATCH_VIDEO_ON_MOBILE` → picks `WATCH_VIDEO`.
2. `taskOf falls back to legacy application id and task_config` — quest `config: { application:{id:'app-legacy'}, task_config:{ tasks:{ WATCH_VIDEO:{ target: 20 } } } }` (delete `task_config_v2` in fixture via override): returns `name:'WATCH_VIDEO'`, `applicationId:'app-legacy'`, `target:20`.
3. `console-only quests are skipped without any request` — processQuest on `PLAY_ON_XBOX` and `PLAY_ON_PLAYSTATION` quests: outcome `'skipped'`, `calls.length === 0`, log contains `requires a linked console`; log contains quest name and task type.
4. `unsupported task types and stream are skipped without requests` — `STREAM_ON_DESKTOP` quest logs `STREAM_ON_DESKTOP` and returns skipped, calls 0; unknown task type returns skipped with log `not supported` and calls 0.
5. `enroll desktop sends location 11 with enrollment serialization` — quest with no enrollment; `enroll(quest, { ctx })`; exactly one call `POST /quests/<id>/enroll` with body `{ location:11, is_targeted:false, metadata_sealed:null, traffic_metadata_raw: null, traffic_metadata_sealed: null }` (use fixture fields); options `serialKey:'enroll'`, `spacingMs: ctx.enrollSpacingMs`, `identity === undefined`; response becomes `quest.user_status`.
6. `enroll mobile uses location 12 and android identity` — `enroll(quest, { mobile:true, ctx })`: body `location:12`; `options.identity === ctx.androidIdentity`; `options.serialKey === 'enroll'`.
7. `enroll is a no-op when already enrolled` — `quest.user_status = { enrolled_at: new Date().toISOString() }`; calls remain 0.
8. `doVideo stops as soon as completed_at is returned` — `ctx.now` start `1_000_000`; `quest.user_status = { enrolled_at: new Date(1_000_000).toISOString() }`; respond `/video-progress` → `{ completed_at: new Date().toISOString() }`; `await doVideo(quest, 60, 0, ctx)`; 1 call, body timestamp `7`.
9. `doVideo clamps to target and sends one final timestamp when not completed` — same setup, target 10, respond `/video-progress` → `{}` always; `await doVideo(quest, 10, 0, ctx)`; call timestamps `[7, 10, 10]` (loop advances 7 then clamp 10, final send at 10); sleep recorded includes `7000`.
10. `doVideo waits for the allowed window before posting when progress is ahead` — enrolled_at at `1_000_000`, ctx now `1_000_000`, progress `50`, target `57`; respond `{}`; record `ctx.now()` and body timestamp per call. Assert the first progress call occurs only after the fake clock has advanced at least 47 seconds, its timestamp is `57`, and no call happens before elapsed 47 seconds.
11. `doVideo rejects missing enrolled_at and deadline overrun` — missing enrolled_at rejects `/missing or invalid enrolled_at/`; maxQuestMs `1000` with target 60, respond `{}` rejects `/deadline/` after fake sleep pushes time past deadline.
12. `doHeartbeat uses configured application id and terminal call` — quest `PLAY_ON_DESKTOP` target 60, applications id `'app-123'`; respond heartbeat: call 1 `{ progress:{}, completed_at:null }`, call 2 `{ completed_at:'done' }`, call 3 `{ completed_at:'done' }`; `await doHeartbeat(quest, 'PLAY_ON_DESKTOP', 60, ctx)`; 3 calls all `POST /quests/<id>/heartbeat`; bodies `[{ application_id:'app-123', terminal:false }, { application_id:'app-123', terminal:false }, { application_id:'app-123', terminal:true }]`; logs include `1 minute(s) left`; sleeps include `20000`.
13. `doHeartbeat PLAY_ACTIVITY uses stream_key` — body has `stream_key:'call:1:1'` and no `application_id`; respond completes on first call (no terminal until after? design: loop first call returns completed_at then final terminal call → 2 calls; assert final terminal true with stream_key).
14. `doAchievement completes proxy flow and deletes grant` — ctx.respond: `/oauth2/authorize` → `{ location: 'https://discord.com/oauth2/authorized?code=CODE123' }`; `/applications/app-123/proxy-tickets` → `{ ticket:'TICKET' }`; `/oauth2/tokens` → `[{ id:'grant1', application:{ id:'app-123' } }]`; DELETE `/oauth2/tokens/grant1` → null. Quest `ACHIEVEMENT_IN_ACTIVITY` target 5, applications id `'app-123'`. `ctx.activityFetch` returns `{ token:'ACTIVITY_TOKEN' }` for `.proxy/acf/authorize`, `{ status:'ok' }` for `.proxy/acf/quest/progress`; record call headers/body. Assert progress called with `{ progress:5, quest_id:quest.id }`, authorize header `X-Auth-Token === ''`, progress header `X-Auth-Token === 'ACTIVITY_TOKEN'`, Referer includes `discord_proxy_ticket=TICKET` and `platform=desktop`, DELETE called once. Also missing code case rejects `/No OAuth authorization code/`.
15. `questDeadline uses expiry cap and fallback; selectActiveQuests filters` — `questDeadline` with expiry 10_000_000 and now 1000, max 3_600_000 → min; invalid/missing `expires_at` → `now + maxQuestMs`; `selectActiveQuests` keeps active uncompleted unclaimed future-expiry quest, excludes completed (`user_status.completed_at`), claimed, expired, and missing/invalid expiry.
16. `mapWithConcurrency bounds active workers and stops dispatching on error` — gate-based worker over 4 items limit 2: started `[1,2]`, resolve #1 → started adds 3, resolve #2 → adds 4; max active 2, results in input order. Fatal variant: worker 1 rejects `SessionInvalidatedError` while worker 2 pending; `mapWithConcurrency` rejects that error; items 3 and 4 never start even after worker 2 settles.
17. `runQuests isolates one failed quest and completes the rest` — two quests desktop video; ctx.request throws `Error('boom')` for quest A enroll, and for quest B returns `{ enrolled_at: new Date(1_000_000).toISOString(), progress: {} }` on enroll and `{ completed_at: new Date().toISOString() }` on video-progress (makeCtx starts at `1_000_000`); `runQuests(..., { concurrency: 1 })`; outcomes `['failed', 'completed']`; log includes `Failed` and `Completed:`.

- [ ] **Step 2: Run tests, verify failure**

Run: `node --test test/quests.test.js`
Expected: FAIL with `Cannot find module '../lib/quests'`.

- [ ] **Step 3: Implement `lib/quests.js`**

Pinned behavior:
- `taskOf`: tasks from `config.task_config_v2.tasks` else `config.task_config.tasks` else `{}`; pick first name in `TASK_TYPES` present; `applicationId = cfg?.applications?.[0]?.id || quest.config?.application?.id || null`; `target = cfg?.target || 0`; `taskClass`: video for `WATCH_VIDEO`/`WATCH_VIDEO_ON_MOBILE`, desktop for `PLAY_ON_DESKTOP`, console for console tasks, activity for `PLAY_ACTIVITY`, achievement for `ACHIEVEMENT_IN_ACTIVITY`, stream for `STREAM_ON_DESKTOP`, unknown if no task.
- `questName`: `config.messages.quest_name || config.application.name || quest.id`. `isCompleted`/`isClaimed` from `user_status.completed_at`/`claimed_at`.
- `questDeadline(quest, now, maxQuestMs)`: `cap = now + maxQuestMs`; valid finite `expires_at` → `Math.min(expiry, cap)`; otherwise `cap`.
- `selectActiveQuests`: keep `!isCompleted && !isClaimed && Number.isFinite(expiresMs) && expiresMs > now`.
- `enroll`: if `user_status.enrolled_at` return quest; `request('POST', '/quests/<id>/enroll', { location: mobile ? 12 : 11, is_targeted:false, metadata_sealed:null, traffic_metadata_raw: quest.traffic_metadata_raw ?? null, traffic_metadata_sealed: quest.traffic_metadata_sealed ?? null }, { identity: mobile ? ctx.androidIdentity : undefined, serialKey:'enroll', spacingMs: ctx.enrollSpacingMs })`; assign result to `quest.user_status`; return quest.
- `doVideo`: deadline from `questDeadline(quest, ctx.now(), ctx.maxQuestMs)`; validate `enrolled_at` finite; `speed = 7`, `intervalMs = 7000`, `maxFuture = 10`; while `value < needed`: if `ctx.now() > deadline` throw `Error('Quest deadline passed before video progress finished')`; `maxAllowed = Math.floor((ctx.now() - enrolledAt) / 1000) + maxFuture`; if `maxAllowed - value >= speed`: `timestamp = Math.min(needed, value + speed + ctx.random())`; post `/video-progress` `{ timestamp }`; set `quest.user_status = result`; if `result?.completed_at != null` set `completed = true; value = timestamp; break;`; `value = timestamp`; after post, if `value < needed` sleep `intervalMs`; after loop if `!completed` post `{ timestamp: needed }` once; use ctx request default identity (session identity).
- `doHeartbeat`: deadline check before and each loop; `key = taskName === 'PLAY_ACTIVITY' ? 'stream_key' : 'application_id'`; `value = taskName === 'PLAY_ACTIVITY' ? 'call:1:1' : taskOf(quest).applicationId`; loop `POST /heartbeat` `{ [key]: value, terminal:false }`; `quest.user_status = result`; if `quest.user_status?.completed_at` break; `current = progress?.[taskName]?.value || 0`; log `   ${questName(quest)}: ${Math.ceil((needed - current) / 60)} minute(s) left...`; sleep `20000 + Math.floor(ctx.random() * 2000)`; after loop `POST /heartbeat` `{ [key]: value, terminal:true }` and assign `quest.user_status`.
- `doAchievement`: preserve existing flow using `ctx.request` for Discord API (`POST /oauth2/authorize?...`, `POST /applications/<appId>/proxy-tickets`, `GET /oauth2/tokens`, `DELETE /oauth2/tokens/<grantId>`), and `ctx.activityFetch` for `https://${appId}.discordsays.com/.proxy/acf/authorize` and `.../quest/progress`. Headers: `User-Agent` and `x-super-properties` from `ctx.getSession().identity` (decode/serialize `browser_user_agent` = identity.userAgent, `client_build_number` = identity.buildNumber or existing props), plus `content-type: application/json`, `accept-language: en-US`, `X-Auth-Token` (`''` then token), `X-Discord-Quest-ID: quest.id`, `Referer` with `instance_id=example-cl-instance`, `platform=desktop`, `discord_proxy_ticket=ticket`. Target from `taskOf(quest).target`; appId from `taskOf(quest).applicationId`. Error messages keep `No OAuth authorization code received`, `Activity authorization failed: HTTP ...`, `Activity progress failed: HTTP ...`; grant cleanup best-effort `catch(() => {})`.
- `processQuest`: determine `taskOf`; if `!name` log `Skipping ${questName}: unknown task type.` → skipped; if console task log `Skipping "${questName}" [${name}]: requires a linked console and cannot be completed by this script.` → skipped (no enroll/request); stream log `   STREAM_ON_DESKTOP requires a real stream in the desktop app.` → skipped; other unsupported log `Task type ${name} is not supported yet.` → skipped. Supported: log `Starting ${questName} [${name}]`; enroll with `mobile = name === 'WATCH_VIDEO_ON_MOBILE'`; `needed = cfg.target || 0`; `current = quest.user_status?.progress?.[name]?.value || 0`; dispatch video/heartbeat/achievement; log `Completed: ${questName}` → completed. Catch: if `error instanceof SessionInvalidatedError` or `error?.code === 'SESSION_INVALIDATED'` rethrow; otherwise log `Failed ${questName}: ${error.message}` → failed. Return `{ outcome, name, reason? }`.
- `mapWithConcurrency(items, limit, worker)`: `Math.max(1, limit || 1)`; workers pull next index; on first worker throw record `firstError` and stop dispatching; wait for in-flight; if `firstError` rethrow; return results in item order. Results array length = items processed.
- `runQuests(quests, ctx, { concurrency = 2 } = {})`: `mapWithConcurrency(quests, concurrency, (q) => processQuest(q, ctx))`.

- [ ] **Step 4: Run tests, verify pass**

Run: `node --test test/quests.test.js`
Expected: all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/quests.js test/quests.test.js
git commit -m "feat: add quest flows with console skip and bounded runner"
```

---

### Task 4: Wire `index.js` CLI, runtime, and compatibility exports

**Files:**
- Modify: `index.js` (rewrite internals; keep config/constants and `.env`/log helpers)
- Create: `test/index.test.js`

**Interfaces:**
- Consumes: all exports from `lib/session.js`, `lib/discord.js`, `lib/quests.js`.
- Produces:
  - `async initRuntime({ env = process.env, fetchImpl = fetch, log: logFn = log, clientIdentity = env.TOKEN_CLIENT || 'auto', rediscoverSession } = {}) -> { session, scheduler, buildNumber }`:
    - Refreshes build via `refreshBuildNumber({ current: buildNumber, fetchImpl, log: logFn })`.
    - Resolves token via `resolveToken({ env, clientIdentity, buildNumber, fetchImpl, log: logFn })`.
    - Sets module state `session` (resolved `{ token, source, origin, identity }`), `TOKEN = session.token`.
    - Creates scheduler with `getSession: () => session`, `setSession: (next) => { session = { ...session, ...next }; TOKEN = session.token; }`, `rediscoverSession: rediscoverSession || (() => findStoredSession({ buildNumber, fetchImpl, log: logFn }))`, `fetchImpl`, `log: logFn`.
    - Stores `runtime = { session: () => session, scheduler, fetchImpl, log: logFn }`; returns `{ getSession: () => session, scheduler, buildNumber }` or `{ session, scheduler, buildNumber }` with live `session` object (use getters/state object so later swaps visible). Pin return as `{ get session() { return session; }, scheduler, buildNumber }`.
  - `async api(method, route, body, options = {})` — delegates to current scheduler; rejects `Error('Runtime not initialized')` when none.
  - `async run({ dryRun = DRY_RUN, claimRewards = CLAIM_REWARDS, concurrency = MAX_CONCURRENT_QUESTS, now = Date.now } = {}) -> Promise<void>`:
    - Requires runtime (else throws `Runtime not initialized`).
    - `GET /quests/@me`; log blocked message if `quest_enrollment_blocked_until`; `active = selectActiveQuests(data.quests || [], now())`; log `Found ${active.length} active quest(s) from ${(data.quests || []).length} total.`
    - Dry run: for each active quest compute `taskOf`; log `[DRY RUN] ${questName(quest)} [${task.name || 'unknown'}]`; when console task append ` — skipped: requires a linked console`; no actions sent.
    - Real: build `ctx` from runtime (`request: api`, `log`, `sleep`, `now`, `random: Math.random`, `androidIdentity: createIdentity({ kind:'android', label:'Discord Android' }, buildNumber)`, `maxQuestMs: MAX_QUEST_MS`, `enrollSpacingMs: ENROLL_SPACING_MS`, `getSession: () => session`, `activityFetch: runtime.fetchImpl`); call `runQuests(active, ctx, { concurrency })`. Let `SessionInvalidatedError` propagate. Then claim block when `claimRewards` (existing refresh/claim flow via `api`).
    - Log `Run finished.`
  - CLI main behavior:
    - `clearLog()`, `process.on('unhandledRejection', ...)` same log shape.
    - `loadEnvFile()`; `await initRuntime({ env: process.env })`; log `Token source: ${session.source}`; log `Logged in as ${await describeAccount(TOKEN, { identity: session.identity })}`; `await run()`.
    - On `SessionInvalidatedError` in main or loop: log `Session invalidated: log in again in the Discord app or browser, then rerun.` and set `process.exitCode = 1` (no stack/token).
    - Startup other errors: log `Startup error: ${error.message}`, `process.exitCode = 1`.
    - `LOOP_MINUTES > 0`: log repeat message; interval guarded by `running` flag so overlapping ticks are skipped.
    - `finally { clearLog(); }`.
  - Legacy exports on `index.js`: `clearLog`, `loadEnvFile`, `extractTokensFromBuffer`, `collectCandidateTokens`, `validateToken`, `discoverToken`, `resolveToken`, `describeAccount`, `taskOf`, `api`, `questDeadline`, `doVideo`, `doHeartbeat`, `doAchievement`, `run`, plus `initRuntime` for tests. Wrappers for `doVideo(quest, needed, progress)`, `doHeartbeat(quest, taskName, needed)`, `doAchievement(quest)` use a context built from current runtime (throw `Runtime not initialized` if none); `questDeadline(quest, now = Date.now())` delegates with `MAX_QUEST_MS`; session/quest helpers re-exported directly.

- [ ] **Step 1: Write failing tests in `test/index.test.js`**

Fake fetch helper builds `new Response(JSON.stringify(data), { status, headers: { 'content-type':'application/json' } })`. Each test handler must answer URLs by `new URL(String(url)).pathname`:
- `https://discord.com/app` → HTML `<script src="/assets/web.abcdef12.js"></script>`
- `https://discord.com/assets/web.abcdef12.js` → JS `buildNumber:"612123"`
- `/api/v9/users/@me` → `{ username:'tester', id:'123456789' }`
- `/api/v9/quests/@me` → `{ quests: [...], quest_enrollment_blocked_until: null }`

Tests:
1. `require does not run main and exposes legacy exports` — `const index = require('../index');` assert typeof function for all legacy names + `initRuntime`; no fetch occurred.
2. `api rejects before runtime is initialized` — (run after other tests may leave runtime; either call this first or add an internal reset? Pin test order: run this test in a fresh child process? Simpler: export no reset; run test first and tests execute in declaration order; but node:test runs top-level tests sequentially by default. Put it first.) Assert rejects `/Runtime not initialized/`.
3. `initRuntime and dry-run list active quests without actions` — env `{ TOKEN: 'env-token' }`; handler returns active desktop `WATCH_VIDEO`, active `PLAY_ON_XBOX` quest, expired quest, completed quest. `const rt = await index.initRuntime({ env: { TOKEN:'env-token' }, fetchImpl });` assert `rt.session.source === 'environment'`; capture logs by temporarily overriding `console.log` (restore in finally) or pass? `run` logs via module `log`; simplest spy `const logs=[]; const orig=console.log; console.log=(...a)=>logs.push(a.join(' ')); try { await index.run({ dryRun: true }); } finally { console.log=orig; }`; assert routes did not include `/enroll` or `/video-progress`; logs contain `Found 2 active quest(s)` (fixture: 2 active + 2 inactive), `[DRY RUN] Demo Quest [WATCH_VIDEO]`, and a `[DRY RUN]` line for PLAY_ON_XBOX containing `requires a linked console`.
4. `run executes video quest and skips console quest with no console/heartbeat calls` — env token; active quests: desktop `WATCH_VIDEO` target 60, `PLAY_ON_XBOX` target 60. Handler: `/api/v9/quests/@me` returns both; `/enroll` returns `{ enrolled_at: new Date().toISOString(), progress:{} }`; `/video-progress` returns `{ completed_at: new Date().toISOString() }`. `await initRuntime({ env:{TOKEN:'env-token'}, fetchImpl }); const logs=[]; spy console.log; await index.run({ concurrency: 1 });` assert enroll + one video-progress happened for watch quest; no route contains `/heartbeat` or `/console/`; logs include `requires a linked console` and `Completed: Demo Quest`. Note: desktop enroll check response enrolled_at near real current time; `doVideo` uses real `Date.now`; first maxAllowed = floor(small ms/1000)+10 = 10 >= 7 → immediate progress with timestamp 7; if needed 60, response completed_at set so stops. Good.
5. `run aborts with SessionInvalidatedError on 401 and stops further quests` — active 2 watch quests; handler returns 401 for `/enroll`; pass `rediscoverSession: async () => null` to `initRuntime`. `await assert.rejects(index.run({ concurrency: 1 }), (err) => err instanceof SessionInvalidatedError);` assert enroll was called once (for first quest only) and no video-progress; runtime session unchanged. This tests propagation, not CLI logging.
6. `legacy wrappers delegate with current runtime` — after initRuntime in prior test new initRuntime per test; `taskOf` returns expected; `questDeadline` returns number; calling `api('GET','/quests/@me')` with fake handler returns object. (Keep concise.)

- [ ] **Step 2: Run tests, verify failure**

Run: `node --test test/index.test.js`
Expected: FAIL because `initRuntime` is not exported / old implementation lacks scheduler wiring.

- [ ] **Step 3: Implement `index.js`**

Pinned details:
- Keep header comment, requires (`fs`, `path`, `os` only if needed; randomUUID no longer needed directly), config constants at top as in Global Constraints, `LOG_FILE`, `API` imported or re-exported from session (`API` still referenced by wrappers/tests if needed).
- Keep `clearLog()` and `loadEnvFile()` verbatim.
- Keep `sleep` from session and `log` format `new Date().toISOString(), '|', ...args`.
- `run()` ctx `now` should use injected `now` argument function; default `Date.now`. `ctx.activityFetch` uses `runtime.fetchImpl`.
- When calling `runQuests`, a thrown `SessionInvalidatedError` must prevent claim refresh; let it propagate.
- Dry-run does not enroll or progress; no `request` calls besides initial `/quests/@me`.
- In `initRuntime`, `getSession` passed to scheduler reads live module `session`; return getter object.
- Main flow logs token source and account before `run()`. No token in any log.
- Wrapper `doAchievement` etc: build ctx helper `makeQuestContext()` from runtime; works if initialized.
- Update `module.exports` list.

- [ ] **Step 4: Run full test suite and syntax check**

Run: `node --check index.js` then `npm test` (or `node --test`)
Expected: all tests PASS; no syntax errors.

- [ ] **Step 5: Commit**

```bash
git add index.js test/index.test.js
git commit -m "feat: wire identity-aware scheduler and quest flows into CLI"
```

---

### Task 5: Documentation and env example

**Files:**
- Modify: `README.md`
- Modify: `.env.example`

- [ ] **Step 1: Update `.env.example`**

Add optional commented lines after `TOKEN=`:
```dotenv
# Optional: force the client identity used for TOKEN: desktop or web.
# Leave unset/auto to validate with desktop first, then web.
# TOKEN_CLIENT=auto
```

- [ ] **Step 2: Update `README.md` in place**

Changes pinned by spec §10:
- Highlights table: replace `Parallel quests` claim with rate-limit-aware behavior (shared global gate + bounded concurrency), and note console quests are skipped with a clear reason. Keep badges/zero-dependency messaging/layout.
- Step 3: document that discovered tokens are validated and used with the client identity of their storage (desktop app vs browser) and desktop is preferred when both exist; document `TOKEN_CLIENT=desktop|web` for manual tokens. Update the resolution flow text to mention identity-matched validation.
- Step 5: describe bounded concurrency (`MAX_CONCURRENT_QUESTS`), serialized enrollments (`ENROLL_SPACING_MS`), shared global/per-route backoff, and the 401 behavior (one rediscovery from local storage, then clear relogin message and abort).
- Step 7 config table: add `MAX_CONCURRENT_QUESTS` default `2`, `ENROLL_SPACING_MS` default `1000`; mention `TOKEN_CLIENT` env var.
- Supported quest types table: `WATCH_VIDEO` ✅, `WATCH_VIDEO_ON_MOBILE` ✅ (mobile enrollment + video progress), `PLAY_ON_DESKTOP` ✅, `PLAY_ON_XBOX` / `PLAY_ON_PLAYSTATION` ⏭️ skipped — requires a linked console and cannot be completed by this script, `ACHIEVEMENT_IN_ACTIVITY` ✅, `PLAY_ACTIVITY` ⚠️ untested, `STREAM_ON_DESKTOP` ❌.
- Troubleshooting table: `HTTP 401` row — script tries one token rediscovery and retry from local storage, then aborts with `Session invalidated: log in again...`; rerun after logging in. Rate-limit row — global limits pause all requests. Console quest row — skip message is expected; link/console required and script does not attempt it.
- Keep mermaid flow updated or remove stale parallel wording; ensure accurate.

- [ ] **Step 3: Verify docs and full suite**

Run: `npm test` and `node --check index.js`
Expected: all tests PASS. Read `README.md` and confirm no claim that console quests are completed or that parallel unbounded quests/automatic 401 retry loops exist.

- [ ] **Step 4: Commit**

```bash
git add README.md .env.example
git commit -m "docs: document identity-aware sessions, rate limits, and console skip"
```

---

## Self-Review Notes

- Spec coverage: session identity §5 → Task 1; scheduler/429/401 §6 → Task 2; quest handling/console skip/video/heartbeat/achievement/orchestration §7 → Tasks 3–4; config/compat §8 → Tasks 1, 4; testing §9 → each task; docs §10 → Task 5.
- Type consistency: `Identity` shape matches across session/discord/quests `ctx.androidIdentity` and `getSession().identity`; `request` options names (`identity`, `headers`, `withOrigin`, `serialKey`, `spacingMs`) match Task 2 and Task 3; `processQuest` outcomes match Task 3 tests and Task 4 aggregate behavior.
- Review Focus items are explicitly tested in Tasks 1–3 as called out above.
