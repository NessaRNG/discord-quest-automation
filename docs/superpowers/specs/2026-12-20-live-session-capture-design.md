# Live Session Capture from the Running Discord Client — Design

- **Date:** 2026-12-20
- **Status:** Awaiting written-spec review
- **Scope:** Token acquisition only. Quest flows, scheduler, and TUI are unchanged / separate specs.
- **Approach:** Capture the live session over the Chrome DevTools Protocol (CDP) instead of reading tokens from disk.

## 1. Problem

Discord's own client silently refreshes and rotates user tokens. Any token copied
out of the client's storage (`leveldb`), or pasted into `.env`, can go stale at any
moment. When the script uses a stale token, Discord answers `401 Unauthorized`,
and the user has to log in again.

Observed on the user's machine:

- The `.env` token and the only token found in Chrome storage belong to the same
  account but are **different tokens** (the token was rotated).
- Both are dead (`401` with every client identity); the stored Chrome copy is
  stale as well.
- Discord stays logged in normally while the script is not running, so the
  session problem is tied to using a stale copy, not to the account.

The installed clients also differ from the constants the script pretends to be
(Chrome `159.0.8154.113` vs `138`, Discord `app-1.0.9275` vs `1.0.9236`,
timezone UTC+7 vs `UTC`), which makes any replay less faithful.

## 2. Goals

- Always use the **live** session of a running Discord client, so a rotated token
  can never cause a `401` / forced re-login.
- Support both the Discord desktop app and the Discord web client in Chrome,
  auto-detected.
- Replay the captured request's client headers (user agent, super properties,
  locale, timezone, fetch metadata) so requests look like the client they came
  from.
- Keep the token in memory only; never log or persist it.
- Gracefully fall back to the existing `.env` / storage discovery when no
  debuggable client is available.
- Preserve the contract: zero dependencies, CommonJS, top-of-file constants, and
  the legacy `index.js` exports.
- Add dependency-free tests with `node:test`.

## 3. Non-goals

- Driving quest requests inside the client page (approach C). We only observe a
  request the client itself makes.
- Decrypting, reading, or writing the client's on-disk database.
- Changing quest flows, rate limiting, or the mobile enrollment shape.
- Launching or restarting Discord/Chrome on the user's behalf. The user starts
  the client with the debugging flag.
- Supporting Node < 22 for live capture (it needs the global `WebSocket`); the
  rest of the script keeps working on Node ≥ 18.

## 4. Architecture

| File | Responsibility | Depends on |
| --- | --- | --- |
| `lib/cdp.js` (new) | DevTools target discovery over HTTP and a minimal CDP client over WebSocket. | Node built-ins, global `fetch`/`WebSocket` (injectable) |
| `lib/session.js` | Existing discovery/identity code plus `captureLiveSession()` and replay-header support. | `lib/cdp.js` (injected), `fetch` |
| `lib/discord.js` | Unchanged scheduler; it already builds headers via `headersFor`. | `lib/session.js` |
| `index.js` | Resolution order, configuration, logging, wiring. | all of the above |
| `test/cdp.test.js` (new) | CDP discovery/protocol/capture tests with fake fetch and fake WebSocket. | `node:test` |
| `test/session.test.js`, `test/index.test.js` | Additions for replay headers and resolution ordering. | `node:test` |

Boundaries:

- `lib/cdp.js` knows nothing about Discord or tokens; it exposes targets and a
  CDP connection.
- `lib/session.js` decides what a captured session means (token, identity,
  replay headers).
- `index.js` decides the resolution order and what is logged.

## 5. CDP client (`lib/cdp.js`)

### Discovery

```js
discoverTargets({ hosts = ['127.0.0.1:9222', '127.0.0.1:9223'], fetchImpl = fetch,
  timeoutMs = 2000 } = {}) -> Promise<Array<{ id, title, url, webSocketDebuggerUrl, host }>>
```

- For each host in order, `GET http://<host>/json/list` with a short timeout.
  Connection errors and non-200 responses are ignored (a port with nothing
  listening is normal).
- Parses the JSON array and keeps only entries with `type === 'page'`,
  `webSocketDebuggerUrl`, and a `url` starting with `https://discord.com/`
  (Discord app, Chrome tab, or any Chromium browser).
- Results are ordered by host, then by target order as returned. Entries from
  hosts that fail are skipped.
- An optional explicit `CDP_URL` (`http://host:port`, `host:port`, or a
  `ws://...` URL) replaces probing: an HTTP URL is queried for `/json/list`, a
  `ws://` URL is used directly as the target.

### Connection

```js
connectCdp(wsUrl, { webSocketImpl = globalThis.WebSocket, timeoutMs = 10000 } = {})
  -> Promise<{ send(method, params, { timeoutMs }?), on(event, handler),
               off(event, handler), close() }>
```

- Throws `CdpUnsupportedError` when `webSocketImpl` is undefined, with the
  message: `Live session capture requires Node 22+ (global WebSocket).`
- Requests are JSON `{ id, method, params }`; responses resolve/reject by `id`.
  Events (`{ method, params }`) are dispatched to registered handlers.
- Each request has its own timeout; the open handshake has one too.
- `close()` closes the socket and rejects every pending request with
  `CdpClosedError`. Socket errors/closes do the same.
- A CDP error response rejects with `CdpError` carrying `code` and `message`.

## 6. Live capture (`lib/session.js`)

```js
captureLiveSession({ hosts, cdpUrl, fetchImpl = fetch, webSocketImpl,
  log = () => {}, timeoutMs = 15000 } = {})
  -> Promise<{ token, identity, headers, source, origin }>
```

Flow:

1. `discoverTargets(...)`. If none, throw `LiveCaptureError('No debuggable Discord client found')`.
2. `connectCdp(target.webSocketDebuggerUrl, ...)`.
3. `Page.enable`, `Network.enable`.
4. Subscribe to `Network.requestWillBeSent` and
   `Network.requestWillBeSentExtraInfo` (the latter is cached by `requestId`
   when it arrives before the former).
5. `Page.reload({ ignoreCache: false })` to make the client issue its normal
   authenticated API traffic.
6. Resolve on the first request where:
   - the URL starts with `https://discord.com/api/`,
   - the method is not `OPTIONS`,
   - headers contain `authorization` (case-insensitive).
7. Merge the cached `ExtraInfo` headers for that `requestId` if present.
8. Close the connection and return the session.
9. If nothing matches within `timeoutMs`, throw
   `LiveCaptureError('Timed out waiting for an authenticated Discord request')`.

### Identity from captured headers

- `origin`: `{ kind: 'desktop', label: 'Discord Desktop (live)' }` when the
  user agent contains `Electron`, otherwise
  `{ kind: 'web', browser: <from UA: Chrome | Edge | Firefox | Brave?>, label: '<Browser> (live)' }`.
  Brave is not distinguishable from Chrome by user agent, so it is reported as
  Chrome.
- `identity = { kind, label, userAgent, properties, buildNumber, replayHeaders }`.
  - `userAgent` is the captured `user-agent` header.
  - `properties` is the parsed, base64-decoded `x-super-properties` object, or
    `{}` if missing/unparseable (then `headersFor` keeps its existing defaults).
  - `buildNumber` comes from `properties.client_build_number` when present.

### Replay headers

Only headers that describe the client are replayed; request-specific ones are
not:

- Replayed: `accept`, `accept-language`, `user-agent`, `x-super-properties`,
  `x-discord-locale`, `x-discord-timezone`, `x-debug-options`, `pragma`,
  `priority`, `sec-ch-ua`, `sec-ch-ua-mobile`, `sec-ch-ua-platform`,
  `sec-fetch-dest`, `sec-fetch-mode`, `sec-fetch-site`, `origin`, `referer`.
- Never replayed: `authorization` (the scheduler sets it from the session),
  `cookie`, `content-length`, `host`, `connection`, `content-type` (set per
  body), and any unknown header.

`headersFor(identity, token, options)` starts from `identity.replayHeaders`
when present, then applies the existing logic: `Authorization` from the token,
`User-Agent` / `x-super-properties` from the identity, origin/referer according
to `withOrigin`, and `content-type` for JSON bodies. Android identity requests
(mobile enrollment) ignore `replayHeaders` entirely and keep the current
Android shape.

## 7. Resolution order and configuration (`index.js`)

For each run:

1. `TOKEN` in environment / `.env` (manual override) → existing `resolveToken`
   behavior, unchanged.
2. Otherwise, unless live capture is disabled, `captureLiveSession(...)`:
   - On success, validate once with `validateToken(token, { identity })`.
     - Valid → use it (`source: 'live client capture'`, origin label).
     - Invalid → log one line and continue.
   - On `LiveCaptureError` / `CdpUnsupportedError` → log one line and continue.
3. Fall back to existing storage discovery (`resolveToken`).

Configuration:

| Variable | Default | Meaning |
| --- | --- | --- |
| `CDP_URL` | unset | Explicit CDP endpoint (`http://host:port`, `host:port`, or `ws://...`). |
| `DISABLE_LIVE_CAPTURE` | unset | `1`/`true` skips live capture entirely. |
| `CDP_HOSTS` | `127.0.0.1:9222,127.0.0.1:9223` | Comma-separated hosts to probe when `CDP_URL` is unset. |

Startup output stays token-free, e.g.:

```
Token source: live client capture (Discord Desktop (live))
Logged in as ronggow (id ending ...1234)
```

Fallback output is one line, e.g.:

```
Live capture unavailable (No debuggable Discord client found); falling back to token discovery.
```

## 8. Error handling

| Situation | Behavior |
| --- | --- |
| No debug port open | Log once, fall back to discovery. |
| Discord page not among targets | Log once, fall back. |
| Node < 22 (no WebSocket) | Log once, fall back. |
| Capture timeout | Log once, fall back. |
| Captured token fails validation | Log once, fall back. |
| `TOKEN` explicitly set | Live capture is not attempted. |

Live capture never crashes the run; all failures degrade to today's behavior.

## 9. Security and privacy

- Captured token and headers live in process memory only; nothing is written to
  disk or `.env`.
- The token is never logged, and error messages never include header values.
- Cookies are never replayed.
- The debug port is a local, powerful interface: the README warns to close it
  (restart the client normally) when done, and the script only connects to
  `127.0.0.1` unless `CDP_URL` explicitly says otherwise.

## 10. Testing

`test/cdp.test.js` (fake `fetch`, fake `WebSocket`):

- Discovery probes hosts in order, ignores refused ports, filters non-Discord
  and non-page targets.
- `CDP_URL` as HTTP URL bypasses probing; `ws://` URL is used directly.
- Request/response correlation, event dispatch, per-request timeout, and
  `close()` rejecting pending requests.
- `CdpUnsupportedError` when no WebSocket implementation exists.

`test/session.test.js` additions:

- Identity from captured desktop headers (Electron UA) and web headers.
- Replay filter drops `authorization`, `cookie`, `content-length`, unknown.
- `headersFor` merges replay headers and overrides auth/user-agent/super
  properties; Android identity ignores replay headers.
- Capture flow with a fake CDP connection: ignores unauthenticated requests,
  merges `ExtraInfo`, times out with a clear error.

`test/index.test.js` additions:

- `initRuntime` prefers live capture when `TOKEN` is unset.
- `TOKEN` overrides live capture.
- `DISABLE_LIVE_CAPTURE=1` skips it.
- Capture failure falls back to discovery.
- Startup logs never contain the token.

All existing tests (57) must stay green.

## 11. Documentation

- `README.md`: one-time setup for each client:
  - Discord: fully quit, then run
    `"%LOCALAPPDATA%\Discord\app-<version>\Discord.exe" --remote-debugging-port=9223`.
  - Chrome: close it, then run
    `chrome.exe --remote-debugging-port=9222` (normal profile).
  - Note that Node ≥ 22 is required for live capture, that `.env` is now
    optional, and to restart the client normally afterwards.
- `.env.example`: document `CDP_URL`, `CDP_HOSTS`, `DISABLE_LIVE_CAPTURE`.

## 12. Risks

- **Discord may ignore `--remote-debugging-port`.** Electron apps can disable
  it. If so, the Chrome path still works, and the fallback keeps the script
  usable. Verified during implementation on the user's machine.
- **`Page.reload` logs the client out in a broken session.** It is the same as
  the user pressing Ctrl+R; if the session is already invalid the client shows
  the login screen, which the capture reports as a timeout.
- **Header replay could conflict with a rotated token.** The captured token and
  headers come from the same request, so they stay consistent.
