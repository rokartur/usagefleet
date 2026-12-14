<p align="center">
	<img src=".github/banner.png" alt="UsageFleet" width="100%">
</p>

<p align="center">
	<a href="https://www.npmjs.com/package/@usagefleet/cli"><img src="https://img.shields.io/npm/v/@usagefleet/cli?style=flat-square&color=000&labelColor=000&logo=npm&logoColor=fff" alt="npm"></a>
	<a href="https://www.npmjs.com/package/@usagefleet/cli"><img src="https://img.shields.io/npm/dm/@usagefleet/cli?style=flat-square&color=000&labelColor=000" alt="npm downloads"></a>
	<a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0--or--later-000?style=flat-square&labelColor=000" alt="GPL-3.0-or-later"></a>
</p>

One subscription, many machines. UsageFleet reports Anthropic's **own**
5-hour and weekly utilization and splits it across the device groups you define,
so you can see which laptop, desktop or server burned the window.

**[usagefleet.com](https://usagefleet.com)** — sign up with an email and a password.
Free, with no plans and no device limit. Or [run your own server](#self-host).

## What you get

<img src=".github/dashboard.png" alt="Dashboard: 5-hour, weekly and Fable utilization split by group, each group against its slice, and spend this week" width="100%">

The percentages are Anthropic's, not an estimate: a small collector on each
machine reads them from Anthropic's own usage endpoint (the one Claude's
`/usage` screen uses) with the Claude login you already have there, falling
back to the `anthropic-ratelimit-unified-*` response headers for API keys.
UsageFleet only *splits* them — each rise of the percentage is attributed to
the groups active when it happened, weighted by estimated cost; a rise no
monitored device explains is spread over the groups in the same proportion.

A group's number is measured against **its own slice** of the account (1/N with
N groups), so "62%" means that group used 62% of its budget — not 62% of yours.

## Get started

1. Sign in at [usagefleet.com](https://usagefleet.com).
2. **Devices** → add a device, pick a group, copy the token (shown once).
3. On that machine:

```bash
npm i -g @usagefleet/cli
usagefleet login uf_xxx
```

The dashboard fills in within a minute. Same two commands on macOS, Linux and
Windows; the collector then runs in the background at login and updates itself.
Full manual: **[apps/cli/README.md](apps/cli/README.md)**.

> Phones are out of scope — the Claude mobile app keeps no local usage logs.

## What it reads, what it sends

Read-only tailing of local agent logs: Claude Code
(`~/.claude/projects/**/*.jsonl`), Claude Desktop agent-mode sessions, and the
[pi](https://github.com/badlogic/pi-mono) agent (Anthropic-provider records
only), the jcode agent and its pj fork, and the agent CLI (`~/.agents/sessions`)
(Claude subscription turns only).

Uploaded: token counts, model, session id, hostname, working directory, git
branch. Never uploaded: prompts, responses, file contents, or your Claude
credentials — the limits reading is signed locally and only the resulting
percentages leave the machine.

## Self-host

The server is one Docker image and a Postgres database.

```bash
git clone https://github.com/rokartur/usagefleet && cd usagefleet
cp .env.example .env   # set POSTGRES_PASSWORD, BETTER_AUTH_SECRET, BETTER_AUTH_URL,
                       # ADMIN_EMAILS and ADMIN_PASSWORD
docker compose up -d   # pulls ghcr.io/rokartur/usagefleet, migrates at boot
```

The app listens on `127.0.0.1:3000`; put an HTTPS reverse proxy in front of it
and set `BETTER_AUTH_URL` to the public origin. Sign in with an `ADMIN_EMAILS`
address and `ADMIN_PASSWORD`, then change the password on `/account`.

Sign-in is email and password only, and the server sends no mail. Accounts are
created on `/admin`, where an admin also sets a new password for anyone who
forgot theirs and an optional device limit per account. `ALLOW_SIGNUP=true`
opens the sign-up form to visitors.

Point each collector at your server when you pair it (the command on the Fleet
page already carries the flag):

```bash
usagefleet login <token> --endpoint https://usage.example.com
```

There are no plans. An account has no device limit until an admin (`ADMIN_EMAILS`)
sets one for it in `/admin`.

## Also in the box

- **Alerts** — desktop notification the first time a window crosses a threshold,
  with a mode per device: quiet (95), standard (80 / 95), steady (every 10) or
  critical (80, 90, 95..99, then every 0.1).
- **Guard** — a prompt hook for Claude Code, pi, jcode, pj and agent, kept installed
  by the collector, that refuses new prompts (tool calls in jcode and pj) once a
  group is over a window it blocks on, on the account that harness runs on. Switched
  on the dashboard only. Fails open on any problem.
- **Spend** — cost estimate per window, group and model, from published pricing.
- **History** — past 5-hour blocks and weeks.

## Usage over time

<img src=".github/usage-over-time.png" alt="Usage over time, one line per group, with per-group token and cost totals" width="100%">

Pick a period, a metric (billable, total, input, output, cache-read or cost) and
what to split the lines by: group, model, device or source. The filters narrow
by the same four, so "Opus on the two work desktops, last 90 days" is a few
clicks. The ledger under the chart totals the same slice.

## Development

Bun Workspaces, one lockfile: `apps/server` (Elysia + better-auth + Drizzle +
Postgres, `@usagefleet/server`), `apps/web` (the browser client: Vite, React 19 with
the React Compiler, TanStack Router), `packages/shared` (usage math, messages) and
`apps/cli` (`@usagefleet/cli`, zero runtime deps).

```bash
docker run -d --name usagefleet-db -e POSTGRES_DB=app -e POSTGRES_USER=app \
  -e POSTGRES_PASSWORD=app -p 5432:5432 postgres:17-alpine
cp .env.example .env   # one .env at the repo root serves compose and dev
bun install
bun run db:migrate
bun run dev            # http://localhost:3000 (Vite; /api goes to the server on :3001)
bun run test           # usage math + collector unit tests
```

Schema changes: edit `apps/server/src/db/schema.ts`, run `bun run db:generate`,
commit the SQL under `apps/server/drizzle/`.

| Path | What |
|------|------|
| `apps/server/src/db/` | Drizzle schema (auth, groups, devices, usage) |
| `packages/shared/src/usage/` | fold, windows, pricing (pure, tested); the group split lives in `apps/server/src/lib/data.ts` |
| `apps/server/src/modules/v1/usage.ts` | ingestion endpoint (`x-api-key`, dedup on `uuid`) |
| `apps/web/src/routes/_dash/` | dashboard, fleet, account, admin |
| `apps/cli/` | the `usagefleet` collector |

- [`docs/architecture.md`](docs/architecture.md) — request flow, data model, auth, device limits.
- [`docs/usage-math.md`](docs/usage-math.md) — fold, windows, the group split, pricing.
- [`docs/collector.md`](docs/collector.md) — CLI internals.
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — setup, style, what to read first.
- [`SECURITY.md`](SECURITY.md) — reporting a vulnerability.

## License

[GPL-3.0-or-later](LICENSE). Run it, modify it — published modifications stay
under the same license.
