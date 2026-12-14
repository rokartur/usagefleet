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

One Docker image and a Postgres database. You need a Linux box with Docker
Compose and a domain pointing at it. Nothing is built locally: compose pulls
`ghcr.io/rokartur/usagefleet:latest`.

**1. Get the two files**

```bash
mkdir usagefleet && cd usagefleet
curl -fsSLO https://raw.githubusercontent.com/rokartur/usagefleet/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/rokartur/usagefleet/main/.env.example -o .env
```

**2. Fill in `.env`**

| Variable | Value |
|----------|-------|
| `POSTGRES_PASSWORD` | a long random string: `openssl rand -hex 24` |
| `BETTER_AUTH_SECRET` | `openssl rand -base64 32`; keep it, it also encrypts stored tokens |
| `BETTER_AUTH_URL` | your public origin, e.g. `https://usage.example.com` |
| `ADMIN_EMAILS` | your email; this account gets `/admin` |
| `ADMIN_PASSWORD` | first password for that account, 8+ characters |
| `TRUST_PROXY` | `1` with one reverse proxy in front (step 4) |

Everything else is optional and explained in [`.env.example`](.env.example):
open sign-up (`ALLOW_SIGNUP`), proxy addresses (`TRUSTED_PROXIES`), browser
push notifications (`VAPID_*`).

**3. Start it**

```bash
docker compose up -d
docker compose logs -f web   # migrations run at boot
```

The app listens on `127.0.0.1:3000` only, never on a public interface.

**4. Put HTTPS in front**

Any reverse proxy works. With [Caddy](https://caddyserver.com) on the same host
this `Caddyfile` is the whole config, certificate included:

```
usage.example.com {
	reverse_proxy 127.0.0.1:3000
}
```

`BETTER_AUTH_URL` must be the `https://` address users open, or sign-in fails.

**5. Sign in and pair machines**

Sign in with the `ADMIN_EMAILS` address and `ADMIN_PASSWORD`, change the password
on `/account`, then clear `ADMIN_PASSWORD` in `.env`. Add a device on the Fleet
page and run the command it shows on that machine. It names your server:

```bash
npm i -g @usagefleet/cli
usagefleet login <token> --endpoint https://usage.example.com
```

Without `--endpoint` the collector reports to usagefleet.com.

**Users.** The server sends no mail. An admin creates accounts and resets
passwords on `/admin`, and can set a device limit per account (none by default).
`ALLOW_SIGNUP=true` lets anyone with the URL register.

**Update.** Every push to `main` publishes a new image:

```bash
docker compose pull && docker compose up -d
```

**Back up.** All history lives in the `pgdata` volume; `docker compose down -v`
deletes it.

```bash
docker compose exec -T db pg_dump -U app app > usagefleet.sql        # back up
docker compose exec -T db psql -U app app < usagefleet.sql           # restore into an empty db
```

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
