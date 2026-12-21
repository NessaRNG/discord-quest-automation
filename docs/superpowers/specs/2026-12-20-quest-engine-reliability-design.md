# Quest Engine Reliability and Task Support — Design

- **Date:** 2026-12-20
- **Status:** Awaiting written-spec review
- **Scope:** Quest engine only. The terminal UI is a separate follow-up spec.
- **Approach:** A — split the engine into small internal modules with unit tests.

## 1. Problem

`node index.js` can hit a global rate limit and then fail every quest with
`HTTP 401: {"message": "401: Unauthorized", "code": 0}`, after which the user has to
log in again. The current implementation has three contributing flaws:

1. **Client-identity mismatch.** Token discovery accepts a token from any local
   source (desktop app, Chrome/Edge/Brave/Firefox storage, or `.env`) and then sends
   every request with a hard-coded Windows Electron `User-Agent` and
   `x-super-properties`. A token issued to a browser session is used as if it came
   from the desktop client.
2. **No shared rate-limit coordination.** Each request handles `429` on its own.
   Quests are started with `Promise.allSettled`, so while one request sleeps,
   every other request keeps firing — including the strongly limited
   `POST /quests/{id}/enroll` route. A global `429` pauses only the request that
   received it.
3. **No recovery from `401`.** A `401` throws immediately. Concurrent quests keep
   sending the same rejected token, and nothing attempts to re-resolve the session
   or stop the run cleanly.

Separately, `PLAY_ON_XBOX` and `PLAY_ON_PLAYSTATION` are routed through the
desktop heartbeat loop. Discord only offers `/console/start` / `/console/stop`
for those tasks, and real completion requires a linked console playing the game,
so the script cannot complete them. Those quests should be skipped explicitly
instead of sending doomed requests.

## 2. Goals

- Send every authenticated request with the client identity that matches the
  active token (the single exception is mobile enrollment, which follows Discord's
  Android request shape described in §5).
- Coordinate `429` handling and rate-limit buckets across all callers, and bound
  quest concurrency so enrollments are not sent in a burst.
- On `401`, attempt one session re-resolution and retry once; otherwise abort the
  run with a clear message and no further requests.
- Make both `WATCH_VIDEO` and `WATCH_VIDEO_ON_MOBILE` work end-to-end.
- Skip console-only quests with a clear explanation; do not attempt to complete
  them.
- Preserve the current contract: zero dependencies, Node ≥ 18, `node index.js`,
  top-of-file config constants, token never printed.
- Add dependency-free tests using `node:test` and mocked `fetch`.

## 3. Non-goals

- Xbox / PlayStation quest enrollment, `/console/start`, `/console/stop`, or any
  console completion flow. These require a real linked console and are skipped.
- Terminal UI (follow-up spec).
- Reward claiming (still requires hCaptcha; `CLAIM_REWARDS` stays off).
- Real `STREAM_ON_DESKTOP` support.
- New npm dependencies, build step, or TypeScript.
- Changes to `resolveToken`'s public shape beyond additive fields.

## 4. Architecture

Dependency-free CommonJS modules under `lib/`, with `index.js` as CLI entry and
orchestrator:

| File | Responsibility | Depends on |
| --- | --- | --- |
| `lib/session.js` | Token discovery with origin tracking, per-origin client identities, header builders, validation, account lookup, build-number refresh. | Node built-ins, `fetch` injection |
| `lib/discord.js` | Shared request scheduler: global gate, per-route buckets, bounded concurrency, `429` handling, `401` session recovery, JSON parsing and typed errors. | `lib/session.js` (via injected callbacks) |
| `lib/quests.js` | Task detection/selection, enrollment (desktop and mobile), video progress, desktop heartbeat, activity achievement, console-quest skip. | `lib/discord.js` request function |
| `index.js` | Config constants, `.env` loading, CLI lifecycle, startup output, run loop, public exports. | `lib/session.js`, `lib/discord.js`, `lib/quests.js` |
| `test/*.test.js` | Unit and integration-style tests with fake `fetch` and fake clocks/timers. | `node:test`, `node:assert/strict` |

Unit boundaries are explicit:

- `lib/session.js` knows nothing about HTTP scheduling. It exports pure header and
  identity builders plus discovery/validation helpers that accept a `fetch`
  implementation.
- `lib/discord.js` owns every request. It receives a `getSession()` accessor and a
  `rediscoverSession()` callback instead of reading storage itself.
- `lib/quests.js` receives `request(method, route, body, options)` and a session
  descriptor; it contains no header or rate-limit logic.
- `index.js` wires them together and keeps the existing module exports compatible
  where practical.

## 5. Session and client identity (`lib/session.js`)

### Origin tracking

`storageDirectoryCandidates()` returns entries tagged with an origin descriptor:

- `{ kind: 'desktop', label: 'Discord' | 'Discord PTB' | 'Discord Canary' }`
- `{ kind: 'web', browser: 'Chrome' | 'Edge' | 'Brave' | 'Firefox', label }`

Scanned tokens are deduplicated in discovery order, keeping the first origin
verified. Desktop storage is scanned before browser storage, so a logged-in
desktop app wins.

### Identity construction

`createIdentity(origin, buildNumber)` returns `{ kind, label, userAgent, properties,
buildNumber }`:

- **Desktop:** the existing Electron `User-Agent` and `x-super-properties` shape
  (Windows values, configured build number, stable client version).
- **Web:** browser-appropriate `User-Agent` (Chrome/Chromium, Edge, Firefox), and a
  web `x-super-properties` payload (`browser`, `browser_user_agent`,
  `browser_version`, `os`, `client_build_number`, referrer fields). Firefox omits
  Chromium `sec-ch-ua*` hints.

`headersFor(identity, token, options)` produces `Authorization`, `User-Agent`,
`x-super-properties`, locale/debug headers, fetch metadata, `Origin`/`Referer` for
authenticated Discord API calls, and `Content-Type` when a JSON body is sent.

### Resolution and validation

`resolveToken()` returns `{ token, source, origin, identity }`:

1. `TOKEN` from environment/`.env`:
   - `TOKEN_CLIENT=desktop|web` forces the identity kind.
   - Unset/`auto`: validate with desktop identity first, then web identity.
   - A token that fails validation with both falls through to discovery.
2. Local storage discovery: validate each candidate with the identity matching its
   storage origin. No token is ever logged.

`discoverToken()` remains available and returns the first validated token.

On re-resolution (`rediscoverSession()`), discovery runs again and returns the
first valid candidate with its origin and identity. If the validated token equals
the currently rejected token, it is treated as no new session (the failure is not
retryable).

### Build number

Build-number refresh keeps its current best-effort behavior and timeout, using
desktop `User-Agent`. Failure falls back to the known build number.

### Mobile enrollment identity

`WATCH_VIDEO_ON_MOBILE` enrollment uses Android headers (Android `User-Agent`,
Android `x-super-properties`, request body `location: 12`) as the proven mobile
enroll shape. Subsequent `/video-progress` requests use the active session identity.
If a token ever originates from an Android client (future work), the same identity
mechanism applies.

## 6. Rate limiting and `401` recovery (`lib/discord.js`)

### Shared scheduler

One scheduler instance per run/gateway:

- **Global gate:** when a response is `429` with a global scope (body
  `global: true` or `scope: 'global'`, or header `X-RateLimit-Global: true`),
  every request waits until `now + retry_after + margin`. A shared promise/timer
  ensures concurrent callers resume together.
- **Per-route buckets:** track each route bucket keyed by method + normalized route
  + major parameter (quest/application id). Honor
  `X-RateLimit-Bucket`, `X-RateLimit-Remaining`, `X-RateLimit-Reset-After`, and
  `X-RateLimit-Reset` when present. If `Remaining` is `0`, requests for that bucket
  wait until reset. Buckets are updated from every response, including errors.
- **Adaptive backoff when headers are absent:** on a route-level `429`, honor the
  body's `retry_after`; if missing, use exponential backoff with a floor and cap.
- **Bounded concurrency:** max active quest workers defaults to 2 (configurable
  constant). Heartbeat/video polling loops yield between requests, so other quests
  interleave.
- **Enrollment serialization:** `POST /quests/{id}/enroll` requests run one at a
  time with a small spacing delay, because that route is heavily rate-limited.
  Enrollment responses also update the scheduler's bucket state.
- **Retry policy:** a single request is retried on `429`/`5xx`/network errors up to
  a fixed limit, always through the shared gate. `401` is handled separately (below).
  No sleep loop inside individual request handlers.

### `401` recovery

When any authenticated request gets `401`:

1. The scheduler marks the current session epoch as invalid and pauses new
   requests.
2. It invokes `rediscoverSession()` once.
3. If a **different** token validates:
   - Swap the active session, bump the epoch, and retry the failed request once.
   - Requests queued under the old epoch are re-issued with the new session.
4. If discovery fails, returns the same token, or the single retry still returns
   `401`:
   - Fail all pending requests with a `SessionInvalidatedError`.
   - Worker loops stop instead of continuing to send requests.
   - CLI logs a clear instruction: log in again in the Discord app/browser, then
     rerun. Exit code is non-zero.

The scheduler never retries `401` in a loop and never sends additional requests
after a confirmed invalidation.

### Error shape

`DiscordApiError` carries `{ method, route, status, body, retry_after, global }`.
Message formatting stays close to the current log output
(`METHOD /route -> HTTP status: body`) so existing troubleshooting still applies.

## 7. Quest handling (`lib/quests.js`)

### Config access

Quest task config is read from `config.task_config_v2.tasks` first, falling back to
`config.task_config.tasks`. Application id and target are read from
`tasks.<TYPE>.applications[0].id` and `tasks.<TYPE>.target`, with fallback to the
legacy `config.application.id` when `applications` is absent.

### Task selection

- Recognized task types: `WATCH_VIDEO`, `WATCH_VIDEO_ON_MOBILE`,
  `PLAY_ON_DESKTOP`, `PLAY_ACTIVITY`, `ACHIEVEMENT_IN_ACTIVITY`,
  `STREAM_ON_DESKTOP`, `PLAY_ON_XBOX`, `PLAY_ON_PLAYSTATION`.
- Priority: prefer a supported, completable task. `PLAY_ON_XBOX` /
  `PLAY_ON_PLAYSTATION` are only selected when no other recognized task exists on
  the quest. `ACHIEVEMENT_IN_GAME` and other unrecognized types are logged as
  unsupported and skipped.
- Console-only quests are skipped with a log line such as
  `Skipping "<name>" [PLAY_ON_XBOX]: requires a linked console and cannot be completed by this script.`
  No enroll or heartbeat request is sent for them. If a quest has both
  `PLAY_ON_DESKTOP` and `PLAY_ON_XBOX`, the desktop task is chosen.
- `STREAM_ON_DESKTOP` is logged as unsupported and skipped.
- Unknown task types are skipped with a clear log line.

### Enrollment

`enroll(quest, { mobile })`:

- No-op when `quest.user_status.enrolled_at` is already set.
- Desktop: `location: 11`, active session identity.
- Mobile: `location: 12`, Android identity for this request.
- Sends `is_targeted: false`, traffic metadata fields from the quest.
- Updates `quest.user_status` from the response.

### Video quests

Both `WATCH_VIDEO` and `WATCH_VIDEO_ON_MOBILE` use the same progress loop:

- Requires a valid `enrolled_at`; errors clearly if missing/invalid.
- Tracks progress from `user_status.progress[task].value` or `0`.
- Computes allowed timestamp from elapsed time since `enrolled_at` plus a small
  future allowance; advances in fixed increments with jitter, clamped to target.
- Posts `/video-progress` at a safe interval (about 7 seconds) only when the allowed
  window permits it.
- Stops as soon as `completed_at` is set; does not send an extra final post.
- Enforces `MAX_QUEST_MS` and quest expiry via a shared deadline helper.
- At target, sends the final timestamp once if not already completed.
- Honest failure if Discord rejects progress (error surfaced, not swallowed).

### Desktop heartbeat (`PLAY_ON_DESKTOP`, `PLAY_ACTIVITY`)

- Uses application id or stream key as today, posting `/heartbeat` with
  `terminal: false` until `completed_at`, then a final `terminal: true`.
- Respects the shared deadline; logs remaining minutes.
- Poll interval is slightly jittered to avoid synchronized bursts.
- Console tasks never reach this function.

### Activity achievement

`ACHIEVEMENT_IN_ACTIVITY` keeps the existing OAuth + proxy-ticket + `.discordsays.com`
flow, refactored to use the shared request scheduler where it talks to the Discord
API and the active session identity for headers. Activity backend requests keep
their minimal header set. OAuth token cleanup stays best-effort.

### Run orchestration

- `GET /quests/@me` once per run; filter out completed, expired, and claimed quests.
- Skip console-only quests before scheduling any work for them.
- Run supported quests with bounded concurrency (default 2). Each quest failure is
  isolated and logged with its status/body.
- A `SessionInvalidatedError` stops the entire batch immediately and aborts the run.
- `DRY_RUN` lists each active quest with its selected task (and skip reason where
  applicable) without sending actions.
- `LOOP_MINUTES` behavior is preserved; overlapping runs are prevented by not
  scheduling the next tick until the current run settles.

## 8. Configuration and compatibility

Top-of-file constants remain in `index.js`:

- `CLAIM_REWARDS = false`
- `LOOP_MINUTES = 0`
- `DRY_RUN = false`
- `MAX_QUEST_MS = 60 * 60 * 1000`
- New: `MAX_CONCURRENT_QUESTS = 2`
- New: `ENROLL_SPACING_MS` (small delay between enrollments)

Environment variables:

- `TOKEN` (optional, existing behavior)
- `TOKEN_CLIENT` (optional: `desktop` | `web`; auto when unset)

Node ≥ 18 built-ins only. `package.json` gains a `test` script (`node --test`) and
no dependencies. Existing exported helpers (`extractTokensFromBuffer`,
`collectCandidateTokens`, `validateToken`, `discoverToken`, `resolveToken`,
`describeAccount`, `taskOf`, `api`, `questDeadline`, `doVideo`, `doHeartbeat`,
`doAchievement`, `run`, `clearLog`, `loadEnvFile`) remain exported from `index.js`,
delegating to the new modules where applicable.

## 9. Testing

Using `node:test` with injected fake `fetch`, fake timers/sleep, and fixture storage
directories under a temp path:

- **Session:** token extraction (UTF-8/UTF-16, `mfa.` prefix), origin ordering
  (desktop before web), identity-specific validation, `.env` token with
  `TOKEN_CLIENT`, header coherence (`User-Agent` matches `x-super-properties`
  `browser_user_agent`), Firefox omits Chromium hints, no token in log/error text.
- **Scheduler:** global `429` pauses all concurrent callers and resumes together;
  route `429` with `retry_after`; bucket exhaustion via `X-RateLimit-*`; bounded
  concurrency; enrollment serialization; `5xx` retry limit.
- **401 handling:** re-discovery with a new token retries once and continues;
  same token aborts all pending requests with `SessionInvalidatedError`; no request
  is sent after abort; single retry only.
- **Quests:** task selection prefers desktop over console, skips console-only with
  no network call, reads `task_config_v2.tasks.<TYPE>.applications[0].id` and legacy
  fallback; mobile vs desktop enrollment headers and `location`; video loop advances
  within allowed window and stops at `completed_at`; heartbeat terminal call;
  console skip emits reason.
- **Orchestrator:** bounded concurrency with a slow and fast quest; one quest
  failure does not stop others; `SessionInvalidatedError` stops the run.
- Tests never hit the network and never read real user storage; live smoke testing
  remains manual with a real token.

## 10. Documentation

Update `README.md`:

- Explain that tokens are used with the client identity they were found with, and
  `TOKEN_CLIENT` for manual tokens.
- Document the shared rate-limit behavior and the new `401` recovery/relogin flow.
- Update the supported-task table: Xbox/PlayStation marked as skipped (needs a real
  linked console; this script does not complete them), mobile video supported.
- Update troubleshooting (`HTTP 401`, rate limits, console quest skip message).
- Keep the existing layout, badges, and no-dependency messaging.
