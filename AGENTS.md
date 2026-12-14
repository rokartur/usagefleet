# UsageFleet — agent guide

Tracker for one Claude subscription used on many desktops: free, hosted at
usagefleet.com and self-hostable from one Docker image. A CLI
collector tails local Claude JSONL logs and reports both raw token usage and
Anthropic's own rate-limit utilization; the web app splits those official
percentages across device groups.

Workspaces, one lockfile: `apps/server` (Elysia API + better-auth + Drizzle +
Postgres; also serves the web build in production), `apps/web` (browser client only:
Vite, React 19 + React Compiler, TanStack Router), `packages/shared` (usage math,
messages, formatting) and `apps/cli` (`@usagefleet/cli`, zero runtime deps, Node ≥ 20).
Server paths below are under `apps/server/src/`, `lib/usage/` is `packages/shared/src/usage/`.

## Read next

- [`docs/architecture.md`](docs/architecture.md) — request flow, data model, auth,
  device limits, where each subsystem lives. Read before touching routes, schema
  or the ingest API.
- [`docs/usage-math.md`](docs/usage-math.md) — fold, windows, the cost-weighted
  group split, pricing. Read before touching anything that produces a number on
  the dashboard.
- [`docs/collector.md`](docs/collector.md) — CLI internals: watch loop, tailer
  offsets, limits reporting, prompt guard, per-OS autostart, self-update.
- [`README.md`](README.md) — self-host guide; local development is in `CONTRIBUTING.md`.
  `.env.example` is the authoritative env list.
- [`apps/cli/README.md`](apps/cli/README.md) — the CLI's user-facing manual.

## Invariants

Break one of these and the product silently reports wrong numbers or leaks access.

- **Never SUM raw `usage_event` rows.** Claude Code writes one row per streamed
  segment. Fold by `(messageId, requestId)` keeping the largest total first —
  `lib/usage/fold.ts`, mirrored in SQL by `FOLD_KEY`/`ROW_TOTAL` in `lib/data.ts`,
  which every hot query folds through. A new query over `usage_event` copies that
  shape rather than inventing a tie-break. Ingest dedups on `(userId, uuid)`,
  scoped per user so no account can poison another's rows.
- **The headline 5h/weekly percentages are Anthropic's, not ours.** The collector
  reads them from Anthropic's oauth/usage endpoint (response headers on API
  keys); the server only *splits* them per group. The split is **delta
  attribution**: `limit_change_point` records every reading whose pct rose
  (identified accounts only; readings under a minute apart merge at read time),
  plus any fall of 10+ points: Anthropic reset the window early, and the split
  restarts from there (`sinceEarlyReset`),
  and each rise goes to the groups whose events fall in that interval, weighted
  by cost inside it. Per-model limits get their own series, keyed by model id.
  Cost share over the whole window is the fallback when an account has no points.
  The past-windows card reads the split `freezeClosedWindows` stored when the
  window closed, and falls back to cost share only for windows never frozen.
  Token counts are display-only.
- **List prices are a fallback, not the model.** Where an account has enough
  history, `lib/usage/calibration.ts` fits what Anthropic's meter actually
  charges per token bucket (cache reads move it ~16× less than their price
  implies) and stores it on `claude_account.calibration`. A fit is only kept
  when it beats list prices on the held-out slice it was not fitted to — that
  gate is the invariant. Never ship weights without it: a fleet whose rises come
  from machines outside it will happily fit noise. The gate only means something
  if the fit reads the series the split reads, so both go through `mergePoints()`
  and both place events with `anchorTs()` and `lagMs`; every consumer of a split (live cards *and* the
  past-windows card) uses the same weights, or one window reads two ways.
- **Everything limit-shaped is per Anthropic account, not per user.** Anthropic
  meters each subscription separately, so percentages live on `claude_account`
  (keyed by the `accountUuid` the collector reads from `~/.claude.json`) and a
  device counts against every account it reports (Claude Code's, pi's, jcode's:
  `withAccountIds`), its guard against the one the prompting harness runs on, while each usage row
  keeps the account stamped on it at ingest (`usage_event.claude_account_id`), so
  switching a machine between accounts never moves history. One user can hold several.
  Groups work the same way: `usage_event.group_id` is the device's group at ingest,
  so moving a machine to another group moves only its later usage. Reads take
  `GROUP_ID` in `lib/data.ts`, never `devices.group_id` alone.
- **A group's percentage is its budget slice**, i.e. share × 1/slice, where only groups
  with a live (non-revoked) device on that account hold a slice, each the group's
  `slice_weight` over the sum of theirs (`slottedGroups()`): with two equal such
  groups, one at half the account reads 100%. Uncapped past 100% on purpose. A
  watch-only group, or one whose devices all left that account, holds no slice
  and reads its plain account share. Watch-only usage comes off the top: slices
  are of the `100 - watch%` left in that window.
- **Only `login` chooses the server the collector reports to.** `endpoint()` in
  `apps/cli/src/config.ts` is the origin `login --endpoint <url>` stored, else
  usagefleet.com. No env var and no other command can change it: the request
  carries a device token and a log of what the machine works on. The web app
  prints the flag in its install command on every origin but the hosted one
  (`lib/install-command.ts`), or a self-hoster's token would go to the hosted service.
- **Device tokens are stored as SHA-256 only** (`lib/device-token.ts`), shown once
  at creation. Every collector endpoint re-checks the device limit
  (`deviceWithinLimit` → 402) because a lowered limit parks devices without revoking.
- **There are no plans and no payments.** An account has no device limit until an
  admin sets `user_settings.device_limit` in `/admin` (`lib/device-limit.ts`).
- **`usagefleet guard` fails open.** Offline, timeout, junk JSON, old server →
  exit 0. Only an explicit `blocked: true` refuses a prompt, plus a missing device
  token (exit 2, "run `usagefleet login`"), so deleting the token is no bypass.
- **Admin is env-only** (`ADMIN_EMAILS`), never a column, so no session can grant
  itself the panel. `/admin` re-checks server-side. No address is ever confirmed
  (the server sends no mail), so an admin address must never be claimable: the
  sign-up hook in `lib/auth.ts` refuses it, and its account comes from
  `ADMIN_PASSWORD` at boot or from another admin. Keep `changeEmail` off.
- **Rate limits, the promise cache, the reset push sweep and the pool's session pins and token
  refreshes are in-process**: single `web` instance assumed. Add a shared store before running
  replicas; two instances refreshing one Claude token would log the account out.
- **Pool tokens never leave the server.** `claude_account.oauth_sealed` is encrypted with
  `BETTER_AUTH_SECRET` and read only in `lib/pool-oauth.ts`; `poolAccounts()` rows carry it, so
  a loader maps them to plain fields before returning. The pool answers only for a user an admin
  set `pool_enabled` on, and re-checks the device limit like every device endpoint. ChatGPT
  (Codex) and Grok accounts are pooled on self-hosted servers only: every pool path checks
  `providerAllowed()`, so the hosted origin never holds such a token.
- **Trust boundaries validate with arktype and a capped body** —
  `readJsonCapped(req, max, Schema)`. Every free-form string needs an explicit
  ceiling; it lands in Postgres verbatim.

## Conventions

- Usage math lives in `packages/shared/src/usage/` as pure functions with vitest
  cover. Routes and components read it, never reimplement it.
- Data loading: a route in `apps/server/src/modules/web.ts` (`userModule`) or
  `modules/admin.ts` (`adminModule`), called from the web route's loader through the
  Eden client (`apps/web/src/lib/api.ts`); mutations are functions in the server's
  `lib/actions.ts`, exposed the same way and wrapped in `apps/web/src/lib/actions.ts`.
  Query bodies live in `lib/data.ts`. The web client imports only types from the server.
- UI controls come from `@rokartur/ui` (private, GitHub Packages): import `@rokartur/ui/<id>`
  and add `@import '@rokartur/ui/sources/<id>.css'` to `styles/globals.css`, or it renders
  unstyled. Docs per item: `node_modules/@rokartur/ui/components/ui/<id>.md`. Two controls the
  library lacks stay as app code: `components/usage-meter.tsx` (forecast, mark, chart) and
  `components/activity-heatmap.tsx` (fractional values, localized). Installing needs a
  `read:packages` token for `npm.pkg.github.com` in `~/.npmrc`; Docker takes it as the
  `NPM_TOKEN` BuildKit secret, CI from the `NPM_TOKEN` repo secret. Self-hosters never build:
  `docker-compose.yml` pulls the image `.github/workflows/image.yml` publishes.
- Style is enforced, not debated: tabs, single quotes, no semicolons, 120 cols,
  layered import groups. Run `bun run format` and `bun run lint`.
- Schema change: edit `apps/server/src/db/schema.ts` → `bun run db:generate` → commit
  the SQL under `apps/server/drizzle/`. The container applies migrations at boot; keep them
  idempotent-safe. better-auth tables are generated into `db/auth-schema.ts`.
- The codebase comments *why*, not *what*. Keep that when you edit — a comment
  that no longer matches its code is worse than none.

## Blast radius

- **Every push to `main` publishes `@usagefleet/cli` to npm** (`.github/workflows/release.yml`,
  version = manifest major.minor + run number) and installed collectors pull it
  within six hours. CLI changes ship to user machines without a review gate.
- **Every push to `main` also publishes `ghcr.io/rokartur/usagefleet:latest`**
  (`.github/workflows/image.yml`), which self-hosted servers pull.
- `docker compose down -v` drops the `pgdata` volume, i.e. all usage history.
- Migrations run automatically on container start; a bad one takes the app down
  with it.
