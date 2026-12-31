# Architecture

How a token counted on a laptop becomes a percentage on the dashboard, and which
file owns each hop. A path with no workspace in front is under the workspace its
section names: `lib/data.ts` in a server section is `apps/server/src/lib/data.ts`.

## End-to-end flow

```
Claude Code / Desktop / Pi / jcode / pj / agent
  └─ ~/.claude/projects/**/*.jsonl        one line per streamed segment
       └─ cli: scanner → tailer → parser  read from stored byte offset (also ~/.agents/sessions)
       └─ cli: jcode                      ~/.jcode/sessions + ~/.pj/sessions snapshot + journal, per-session watermark
            └─ POST /api/v1/usage         bearer device token, ≤1000 records
                 └─ usage_event rows      deduped on (userId, uuid)
       └─ cli: claude-limits              oauth/usage (sub, free) or 1-token ping (api)
            └─ POST /api/v1/limits        Anthropic's OWN utilization numbers
                 └─ claude_account + limit_sample   keyed by the local login
  dashboard: per account: fold rows → cost share per group → split the official pct
```

Two independent legs. The usage leg is ours (tokens, models, cost estimates);
the limits leg is Anthropic's own truth about how full the account is. The
dashboard's headline numbers come from the limits leg — the usage leg only
decides *whose* usage filled it.

Everything downstream of the limits leg is per Anthropic account: a fleet split
over two Claude subscriptions gets two independent budgets, and each device
counts against every one it reports: Claude Code's login plus the ones pi, jcode
or agent on the same machine sign into.

## Workspaces

- `apps/server` (`@usagefleet/server`): Elysia on Bun, Drizzle + Postgres, better-auth
  (email/password always; Google and GitHub where configured). Owns every byte of data.
  In production it also serves the web client's static build (`modules/spa.ts`), so the
  app still ships as one Docker image.
- `apps/web` (`@usagefleet/web`): the browser client only. Vite SPA, React 19 with the
  React Compiler, TanStack Router, Tailwind v4, `@rokartur/ui`. It imports nothing at
  runtime from the server, only types (`App` for the Eden client, the DTOs).
- `packages/shared` (`@usagefleet/shared`): code both sides run: the usage math
  (`usage/*`), messages and locale resolution, formatting, `install-command.ts`, `site.ts`.

In development `bun run dev` starts both: Vite on :3000 proxies `/api` to the API server
on :3001.

## API server (`apps/server/src`)

`index.ts` composes every route and exports `type App`:

- `/api/auth/*`: better-auth's handler. With no trusted proxy (`TRUST_PROXY` unset) the request reaches it
  without `X-Forwarded-For` (`withoutForgedIp()`): its sign-in throttle would take a lone
  client-written address as the caller's. With one, `TRUST_PROXY` (a hop count, `clientIp()`) and
  `TRUSTED_PROXIES` (the proxies' addresses, `trustedProxies()`, better-auth's form) state one
  promise twice, so `chainFault()` reads each forwarded chain against both and the server logs a
  disagreement once. `.env.example` has the values for Cloudflare and what each line means.
- `/api/v1/{usage,limits}` (`modules/v1/`): the collector's ingest API (device-token auth).
- `/api/v1/pool/v1/{messages,responses,chat/completions,models}` (`modules/v1/pool-*.ts`): the
  account pool: the Claude, ChatGPT (Codex) and Grok subscriptions a user connected on
  `/account`, served as Anthropic's Messages, OpenAI's Responses and Chat Completions APIs
  (`lib/pool.ts`, `lib/pool-oauth.ts`, translation in `lib/chat-completions.ts`, routing math
  in `packages/shared/src/usage/pool.ts`). See "Account pool" below.
- `/api/dashboard` (`modules/dashboard.ts`): the browser's live poll; returns `toDashboardDTO(...)`.
- `/api/web/*` (`modules/web.ts`, `modules/admin.ts`): what the web client's loaders and
  forms call. Built with `webModule`/`userModule`/`adminModule` (`lib/web-module.ts`):
  same-origin only (`Sec-Fetch-Site`, else `Origin`), a session for every route of
  `userModule` (401) and `ADMIN_EMAILS` for `adminModule` (403). Responses are encoded
  with seroval so a `Date` or `undefined` reaches the browser as itself, and gzipped in
  `webModule` itself: no proxy in front compresses that content type. The usage history goes out
  as plain JSON instead (`answerPlainJson()`), ten times cheaper on both ends. Form posts are
  read with `request.formData()` (`parse: 'none'`), JSON bodies are validated by arktype.
  The dashboard reads its live cards and navigation state from `/api/web/dashboard/live`.
  History and past windows load separately after render. Older tabs still use
  `/api/web/dashboard/analysis` for both. The original `/api/web/dashboard` endpoint also
  includes live cards.
- The SPA fallback (`modules/spa.ts`): the web build's files, `index.html` for every other path.

Errors: an `httpError(status, message)` (`lib/session.ts`) answers `{ error: message }`
with its status; anything else is a 500 `Internal error`, its detail only in the server log.

Data access is layered so routes stay thin:

| Layer | File | Job |
| --- | --- | --- |
| session | `lib/session.ts` | `requireUser()` / `requireAdmin()` (env `ADMIN_EMAILS`) |
| reads | `lib/data.ts` | every dashboard/history query + the group split |
| writes | `lib/actions.ts` | mutations (groups, devices, settings) |
| math | `packages/shared/src/usage/*` | pure, unit-tested — see [`usage-math.md`](usage-math.md) |
| limits | `lib/device-limit.ts` | the per-account device limit |
| guards | `lib/rate-limit.ts`, `lib/device-auth.ts`, `lib/device-token.ts` | trust boundary |

`lib/promise-cache.ts` collapses concurrent identical loads, and `lib/closed-usage.ts` keeps what
finished days and windows fold to ([`usage-math.md`](usage-math.md)). Both are in-process only.
`lib/flags.ts` reads the env switches: `ALLOW_SIGNUP` and the `ADMIN_EMAILS` list.

## Web client (`apps/web/src`)

Routing is file-based under `routes/`; loaders call the API through the Eden client in
`lib/api.ts` (`unwrap()` turns a 401 into a redirect to `/login`, a 403 into one to
`/dashboard`, a 404 into `notFound()`), forms through `lib/actions.ts`.

- `_dash.tsx`: authenticated layout; its `beforeLoad` reads `/api/web/dashboard/live` for
  the overview and `/api/web/shell` elsewhere. The API checks the session on every route.
- `_dash/{dashboard,history,windows,fleet,account,admin}.tsx`: the app. `components/app-shell.tsx`
  is its top bar, the links shrunk to icons below 1024px. The overview (`dashboard`)
  shows the live limits and the groups ranked against their slices; the explorer and the
  past windows have their own pages, which read `/api/web/dashboard/history` and
  `/api/web/dashboard/windows` through `hooks/use-analysis.ts::useAnalysis`. The admin's
  view of a user stacks all three.
- `index.tsx` (redirects to `/dashboard`), `login.tsx`, `privacy.tsx`, `terms.tsx`: public surface.

## Data model (`apps/server/src/db/schema.ts`)

- `user` / `session` / `account` / `verification` — better-auth
  generated (`db/auth-schema.ts`), regenerate rather than hand-edit.
- `groups` — a named bucket of devices, owned by a user: its `slice_pct` of the limit, its
  optional `session_cost_limit_usd` and `weekly_cost_limit_usd`, and the two
  `block_on_*_limit` toggles the prompt guard and the pool enforce.
- `devices` — one collector install. `token_hash` (SHA-256, unique) + a display
  prefix, `revoked`, `last_seen_at`, `collector_version`, optional `group_id`,
  and `claude_account_id` (stamped from its limits posts, null until the first).
- `device_account` — every account a device posted limits for, with `seen_at`.
  The device holds its group's slot on each account of its latest round
  (`withAccountIds`), plus its `claude_account_id`.
- `claude_account` — one Anthropic subscription the fleet draws on, keyed
  `(user_id, ext_id)` with `ext_id` = the `oauthAccount.accountUuid` the
  collector reads locally. `ext_id IS NULL` is the bucket for devices whose
  login can't be identified (API-key setups, collectors older than
  multi-account); `NULLS NOT DISTINCT` keeps it to one per user. Holds the
  latest reported utilization (`five_hour_pct`, `seven_day_pct`, resets,
  `model_limits` jsonb) — Anthropic meters each subscription separately, so this
  is per account and not per user. `calibration` jsonb holds this account's
  fitted token-bucket weights and meter lag when its own history beats list
  prices on held-out data, and null when it does not (see `usage-math.md`).
  `oauth_sealed` holds the account's Claude OAuth tokens, encrypted with
  `BETTER_AUTH_SECRET`, once the user connected it to the pool; null otherwise.
- `usage_event` — one raw JSONL segment. Unique on `(user_id, uuid)`, per user so
  no account can poison another's rows; indexed on
  `(user_id, ts)` and `(device_id, ts)`. Never aggregate without folding.
  `claude_account_id` and `group_id` are stamped at ingest from the batch and the
  device, so a machine that changes account or group leaves its history behind.
  `group_id` is NULL when its group was deleted and on rows more than 8 days
  older than migration 0038; reads then take the device's current group (where
  `deleteGroup` moved it).
- `user_settings` — plan preset, token limits, week reset weekday/hour (a grid
  fallback for the past-windows card only — the live weekly window anchors on
  Anthropic's reported reset), the admin-set `device_limit` (null = no limit), and the admin-only
  `enforced_blocking` pin (every group blocks on both windows on an equal,
  non-watch-only slice and no device opts out, whatever the owner stored; the
  stored values return when it lifts), the admin-only `pool_enabled`, and the admin-only
  `viewer_of` (see "Auth and device limits"). Its `*_pct` /
  `model_limits` columns are dead as of migration 0017, which moved them to
  `claude_account`.
- `limit_sample` — peak utilization per `(claude_account, window, window_start)`.
  Claude only reports the *open* window, so this is the only record of how full a
  closed one got; the past-windows card reads it instead of guessing. `split`
  holds the per-group split frozen when the window closed (`freezeClosedWindows`).
- `usage_event` timestamps are stamped by the reporting machine, so ingest
  shifts each batch onto server time before any window or attribution decision,
  using the minimum `receivedAt - sentAt` over an hour-long window held on
  `devices.clock_offset_ms` / `clock_offset_at` (`packages/shared/src/usage/clock.ts`).
- `limit_change_point` — one row per reading that *raised* a window's official
  pct, per `(claude_account, window, model, at)` — `model` is `''` for a whole
  window and the model id for a per-model limit. Nothing is thinned on write:
  this is the full-resolution log, and readings closer together than one poll
  cycle are merged at read time instead (`mergePoints`), so the fit and the split
  can walk the same series. Pruned past the longest window on write. The live
  group split attributes each rise to the groups active in its interval (delta
  attribution — see `usage-math.md`). Identified accounts only.
- `push_subscription` — one browser's Web Push subscription, keyed by its
  endpoint, which must be on a known push service host (`isPushEndpoint`, the
  server POSTs to it). A once-a-minute in-process sweep (`sendDueResetPushes()` in
  `lib/reset-push.ts`, started by `index.ts`) pushes each `limit_sample` window that peaked at 80%+ and
  just passed its reset, and stamps `limit_sample.reset_notified_at` before
  sending so it goes out once. Off unless the three `VAPID_*` vars are set.

## Ingest API contract

Self-hosters can set `COLLECTOR_ACCOUNT_DOMAIN` to an exact email domain.
The server skips limits reports without a matching address. It only accepts usage
for a known matching Anthropic account or an explicitly connected pool account.
Unknown IDs never inherit the device’s last login. This filters reports on receipt.
Collectors still transmit their payloads. The reported address is not proof of ownership.
Existing history stays in the database.

All three endpoints: `x-api-key` or `Authorization: Bearer <device token>` →
`authenticateDevice()` (hash lookup, revoked check) → device-limit re-check
(`deviceWithinLimit()`: a lowered limit parks devices without revoking them, so every
device endpoint asks again). The two
POSTs then read an arktype-validated body through `readJsonCapped`; the GET has
no body. Every free-form string in a schema carries an explicit ceiling: it lands
in Postgres verbatim. A device outside the limit gets `402` from all three, which the guard
treats as open like any other non-OK. `last_seen_at` is touched by the two POST
handlers, and on the `402` path so a parked device still shows as alive.

Ceilings bound what one token can make the server keep or hold, all far above a real fleet: ingest
stores at most 200k rows and 50 billion tokens a device a day and answers `429` past either (the
collector keeps its offsets, `reserveRows()` counts both before the insert), a limits post that names a new account
is skipped once the user holds 50, an account keeps a bounded number of change points a day, and a
device has at most a handful of large bodies in flight at once, each with a deadline (the `sender`
of `readJsonCapped()`). A `content-encoding: gzip` body is inflated only once all of it arrived, and
inflating stops at the route's own ceiling, so a gzip bomb costs what a plain body of that size does.
Any other encoding gets `415`.

A limits post is a device's word. A reset further away than the window it describes is dropped and
the rest of the report kept (`plausibleReset()` in `modules/v1/limits.ts`): stored, it would pin a
window open and hold the group's block with it. And a post never writes the percentages of an
account connected to the pool: the server reads those from the provider itself, so the post only
binds the device to the account and asks for a fresh reading.

A window missing from a reading keeps its last value, because Anthropic drops one on a hiccup. An
account can also lose its 5h window for good: `limits[]` then lists no `session` entry, and both
readers (the collector and `oauthUsageReading()`) say so with `noFiveHourWindow`. The stored
window is cleared once it is over (`lib/data.ts::endedFiveHour`), and the account shows weekly only.

Every route outside `/api/v1/` is refused a body over a few hundred kilobytes before anything reads
it (`oversizedWebBody()` in `lib/rate-limit.ts`). Elysia and better-auth parse a body before the
session is known, so without it an anonymous request would make the server buffer the listener's
whole ceiling, which is sized for the pool's 32 MB.

- `POST /api/v1/usage` — `{ records: [...], sentAt, accountExtId? }`, ≤1000 per batch.
  `accountExtId` is the accountUuid from `~/.claude.json` at send time; rows are
  stamped with that account (else the device's) so a switch keeps history. Responds
  with accepted/duplicate/skipped counts. `sentAt` is the collector's own clock
  at send time and is load-bearing: the server derives the device's clock offset
  from it (see the `usage_event` note above), so it must keep being stamped per
  batch. At-least-once by design: the collector only
  commits a file offset after the server acknowledges, and the unique index
  absorbs the replay. Records older than `devices.created_at` are dropped
  (`skipped`): a fresh collector tails the machine's whole log history, and usage
  from before the token existed is not this device's to report. Records dated in
  the future are *clamped* to arrival time, not dropped — a machine with a fast
  clock would otherwise inflate month and all-time spend permanently, and
  rejecting them instead would be silent data loss, since the collector commits
  its file offsets on any 200 and never reads `skipped`. Clamped rows are counted
  back as `clamped`, because nothing else in the response would reveal a machine
  whose clock is wrong. Each token field must be an integer 0..500,000,000 — the
  columns are int4, and a record outside that is a `400` the collector bisects
  down to and drops, so it is the one wire bound a third-party client has to know.
  `os` is also accepted as `other` (freebsd/sunos/…); the column is a
  display-only enum, so an unlabelled box keeps whatever it had rather than
  forcing a migration.
- `POST /api/v1/limits` — the parsed limits reading (oauth/usage for
  subscriptions, rate-limit headers for API keys), plus the optional
  `account` the collector read from `~/.claude.json`. Upserts `claude_account`,
  stamps the device with it (and its `device_account` row), upserts the peak into `limit_sample`, and — unless
  the account is the unidentified `ext_id = NULL` bucket — appends a
  `limit_change_point` per window whose pct rose.
- `GET /api/v1/limits` — what `usagefleet guard` asks before a prompt.
  `?account=<ext_id>` names the account the asking harness runs on (owner-scoped);
  without it the device's `claude_account_id` is read. Returns
  `{ group, sessionPct, weeklyPct, blocked, blockedWindow, blockedModel,
  blockedPct, blockedUntil, reportedAt }`; the guard reads `blocked` to decide
  and the `blocked*` fields to word the refusal. `blocked` is true only when the
  device's own blocking toggle is on (Fleet page, per machine), its group has
  the matching switch on, that limit is at 100% of the group's budget slice, and
  the last reported utilization is younger than `LIMITS_STALE_MS`
  (15 min). A stale reading never blocks: the limits leg can die while upload
  keeps working, and nothing decays the stored percentage. Per-model limits
  never block here: the guard does not know the prompt's model, and the other
  models stay usable. The pool proxy, which sees the model, blocks on them under
  the switch of their window (`5h` session, anything else weekly). With several
  over, the one resetting last is reported, because the block lasts until then
  (`groupBlock` in `lib/data.ts`). An account with
  `user_settings.enforced_blocking` set from `/admin` skips the device toggle
  and the group switches: both windows block from every device, and the Fleet
  page shows those controls, the weights and watch-only locked.

### Account pool

Every route takes a device token as `x-api-key` or `Authorization: Bearer`, so a client needs
only the base URL (`<site>/api/v1/pool` for Messages clients, `<site>/api/v1/pool/v1` for
OpenAI ones). All answer `403` unless an admin set `user_settings.pool_enabled` and the
device's own `devices.pool_enabled` is on (the Fleet page switch, on by default: off leaves a
token that reports usage and cannot spend a subscription), and
re-check the device limit like every device endpoint.

| Route | Serves | Upstream |
| --- | --- | --- |
| `POST v1/messages` | Claude | `api.anthropic.com/v1/messages`, body passed through |
| `POST v1/responses` | `gpt-*` (Codex), `grok-*` | `chatgpt.com/backend-api/codex/responses`, `cli-chat-proxy.grok.com/v1/responses` |
| `POST v1/chat/completions` | all three, by model prefix (`providerFor`) | translated to Messages or Responses |
| `GET v1/models` | Anthropic's list when `anthropic-version` is sent, else an OpenAI list of every provider | |

Codex CLI reaches the pool through a custom provider in `~/.codex/config.toml`, the device
token in the named env var:

```toml
model_provider = "usagefleet"

[model_providers.usagefleet]
name = "UsageFleet"
base_url = "https://<site>/api/v1/pool/v1"
wire_api = "responses"
env_key = "USAGEFLEET_DEVICE_TOKEN"
```

- Accounts are `claude_account` rows with `provider` set. The user connects each one on
  `/account` (`lib/pool-oauth.ts`): Claude's OAuth code flow with a pasted `code#state`,
  ChatGPT's with the pasted `localhost:1455` address its redirect lands on (nothing listens
  there), Grok's device code flow polled from the browser. The server keeps the tokens sealed
  and refreshes them itself, one refresh at a time per account because Anthropic and OpenAI
  rotate the refresh token.
- **Invariant:** pool tokens never leave the server. `claude_account.oauth_sealed` is opened
  only in `lib/pool-oauth.ts`. `poolAccounts()` rows carry the sealed column, so a loader maps
  them to plain fields before it returns them.
- Manual priority on `/account` applies per provider. Each request tries accounts in
  ascending `pool_priority`, skipping full windows until reset, even mid-session.
  Unranked accounts follow in creation order. With no ranked accounts, automatic
  routing runs a request on the account its session (`x-session-id`, `session_id` or
  `x-grok-conv-id`, else the device) last ran on,
  where its prompt cache lives, while that account is under 100%; otherwise on the emptiest
  (`poolOrder`). A `429` parks the account for the request's model until its reset, because a
  cap on one model leaves the others open, and moves the request to the next account. A parked
  account is asked last instead of skipped: a `429` can pass long before the park ends, and with
  every account parked the client gets the provider's own answer. A `403`
  or an error that says the organization has been disabled moves it too, without parking. The client sees the refusal only when every account refused.
- Every answer carries `x-usagefleet-pool-accepts: gzip, message-threads` (`modules/v1/pool.ts`): what a
  client may send that an older server refuses. A client that saw no such header sends plain bodies and
  the whole conversation.
- **Message threads.** Anthropic keeps the conversation for a few minutes and a `continue` sends only
  the new messages. The thread fields and the beta header pass through, and a `continue` gets no
  identity block: the thread keeps the one its `create` had, and Anthropic refuses a second. A thread
  lives on one account, so `sendPool()` remembers which account wrote each reply of a thread, per
  device. A `continue` never changes which account a request goes to: when that is not the thread's (its
  account is full, parked, removed, or the reply was another device's or from before a restart), the
  answer is Anthropic's own `404` `thread_not_found` with no upstream request, and the client sends the
  whole conversation once. Its usage is booked like any reply's: Anthropic counts the whole prompt.
- The server is the guard for pool requests: no collector hook sees them. A group over its share
  of the provider's whole pool or over a cost limit, for the request's model, by the rule
  `GET /v1/limits` answers with (`lib/data.ts::stackForBlock`), gets `429` with
  `x-should-retry: false`, and the request is never sent upstream. Unlike the prompt hook it
  refuses every request, so a reply in progress stops at its next tool call. `GET /v1/limits`
  measures a device on a pooled account against the same whole pool (`lib/data.ts::limitDashboard`).
  Three things keep the decision off what the device itself reports. The asking device's group is
  read against the slice it is set to hold even when no device of it shows on the pool's accounts
  (`configuredSlice()`): presence comes from limits posts, and a device that posted itself onto
  another account would otherwise be measured against the whole pool. A Claude reading older than
  `LIMITS_STALE_MS` is read again from Anthropic before the decision. And Grok, which reports no
  windows and so never gets a dashboard, has the group's dollar caps applied over the last five
  hours and seven days of what its accounts booked (`rollingCostBlock()`).
- Each subscription token is served only to requests that look like its own CLI's: Claude
  Code's identity block and headers, Codex CLI's `originator` and user agent, the Grok CLI's
  client headers. All three claim the version npm lists as latest (`lib/cli-version.ts`): rechecked every six
  hours in the background, five minutes after a failed check, and at once when a provider
  answers `426` (xAI does to an old Grok CLI), after which the request is sent once more.
  With npm out of reach the last version it gave stands, else the fallback in `lib/pool.ts`.
- Dashboard cards and the account switcher name a pooled ChatGPT or Grok account with its
  provider (`accountLabel`). A Grok account reports no windows, so it gets no live card; its
  usage shows in the history like any other.
- The Codex backend only streams and never stores: `v1/responses` forces `stream: true` and
  `store: false`, and a client that asked for no stream gets the closing event's response.
- A client that hangs up is read for two more seconds (`readClosing()`): the closing event carries
  the usage, so leaving after the last word would otherwise book nothing. A reply cut before that
  event is booked as an estimate, one output token per streamed event (`partial()` of the readers
  in `packages/shared/src/usage/pool.ts`): a reply that books nothing is free to whoever hangs up
  early, and the group's cost limits would never see it.
- Each reply is booked as a `usage_event` (`uuid` `pool:<message or response id>`, a prefix ingest
  refuses from collectors and the fold ranks first, see usage-math.md; the serving
  account, the device's group) and its rate-limit headers are stored like a collector's limits
  post: Anthropic's `anthropic-ratelimit-unified-*`, Codex's `x-codex-primary/secondary-*`
  placed by window length (`codexReading`). Grok replies carry no windows, so a Grok account
  has no percentages, only cost, and a `429` parks it for `retry-after`.
  The agent's own session lines carry no account for such a request, so the collector skips
  them and nothing is counted twice.
- A Claude reply's `anthropic-ratelimit-unified-*` headers describe the whole pool: utilization
  is the share of all accounts together, `x-usagefleet-pool-accounts` their count
  (`poolHeaders`). `x-usagefleet-group-5h-pct` and `-7d-pct` carry the asking device's group
  budget for the same windows, the dashboard's group numbers, absent for a device in no group
  (`groupHeaders`).

Status codes carry meaning to the CLI: `401` revoked/unknown token (stop),
`402` device outside the account's device limit (park, keep data), `400`
malformed records (the collector splits the chunk and retries), `429` backoff.

## Auth and device limits

Sessions are better-auth cookies. Device tokens are a separate, long-lived
credential — issued once in `/fleet`, shown once, stored hashed.

There are no plans. `deviceLimit(userId)` in `lib/device-limit.ts` is the single
source of device caps: `user_settings.device_limit`, which only an admin sets in
`/admin`, and null (the default) means no limit. The same number caps groups.
Devices past a lowered limit are parked (`402`, oldest kept), never revoked.

Sign-in is email (or username) and password, nothing else: no OAuth provider and
no mail, so no address is ever confirmed and no reset link exists. Accounts come
from `/admin` (`createAccount`, `setPassword` in `lib/accounts.ts`, which also
signs the account out everywhere), from `ADMIN_PASSWORD` at boot
(`seedAdmins()`, run by `index.ts` once the server listens, never overwriting a password
already set), or from the sign-up form when `ALLOW_SIGNUP=true`. Because a
sign-up proves no address and `ADMIN_EMAILS` alone opens `/admin`, the
`hooks.before` in `lib/auth.ts` refuses sign-up for an admin address. For the same
reason better-auth's `changeEmail` stays off: with it any session could take an admin
address. Admin is the env list and never a column, so no session can grant itself the
panel, and every route of `adminModule` checks it again on the server.

A viewer is an account an admin pointed at their own on `/admin` (`user_settings.viewer_of`),
meant as one login many people share: the owner connects the pool and issues the device
tokens, the others watch. `requireUser()` hands every route the owner's id on a `GET` and
answers `403` to any other method, so a route needs no viewer check of its own, and
`hooks.before` in `lib/auth.ts` refuses a viewer better-auth's password, profile, delete
session-list and session-revoke endpoints. Deleting the owner deletes its viewers first
(`deleteViewersOf()`): a viewer is one only by that link, and left behind it would be an
ordinary read-write account in the hands of everyone who shares it. `viewer_of` is
`ON DELETE RESTRICT`, so a deletion path that forgets fails instead.
**Invariant:** a route that writes is never a `GET`, and `requireAdmin()` reads the
signed-in user, never `requireUser()`: a viewer of an admin would pass with the admin's
address.

## One instance

Rate limits (`lib/rate-limit.ts`), the promise cache, the closed usage, the reset push sweep and the
pool's session pins, message threads and token refreshes live in the server process. Two instances
refreshing one Claude token would log the account out, so add a shared store before
running replicas.

## Local development

`docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d db` for
Postgres on `localhost:5432`, then `bun run dev`. Point `DATABASE_URL` at that
local instance: a `.env` aimed at the deployed database makes every local signup
and every agent-driven experiment a production write.
Schema changes are always a committed migration: `bun run db:generate`, then
`bun run db:migrate` locally (the container runs it at boot). Commands live in
`package.json`; env in `.env.example`.

## Check a change

- Server logic: `bunx vitest run <name>` in `apps/server`, where `<name>` is the file
  beside the one you changed (`data`, `device-auth`, `device-limit`, `rate-limit`,
  `pool-oauth`). The tests need no database.
- A route's response or body: `bun run typecheck`. The web client reads the server's
  types through Eden, so a changed shape fails in `apps/web`. A fresh clone needs one
  `bun run build` first, for the generated route tree.
- The schema: `bun run db:generate` writes no new file when `db/schema.ts` and
  `apps/server/drizzle/` agree.
- A moved file or a renamed function: `bunx vitest run docs` in `packages/shared`.
