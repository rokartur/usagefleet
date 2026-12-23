# UsageFleet: agent guide

UsageFleet tracks one Claude subscription used on many machines. A collector on each
machine (`apps/cli`, zero runtime dependencies, Node 20) sends token usage and Anthropic's
own limit percentages. The server (`apps/server`: Elysia, better-auth, Drizzle, Postgres)
splits those percentages across device groups and serves the web client (`apps/web`:
Vite, React 19, TanStack Router). `packages/shared` holds the usage math, the messages
and the formatting. Free, hosted at usagefleet.com, self-hostable from one Docker image.

## Before the first edit

- Any change: find its code in [`docs/README.md`](docs/README.md), "Change touches,
  read", and read the document that row names.
- Adding a route, a mutation, a query over usage rows, a migration, a collector command
  or a UI string: follow its list in [`docs/recipes.md`](docs/recipes.md).
- About to write a helper: look for it in [`docs/README.md`](docs/README.md), "Reuse
  before adding".
- Writing "account", "limit", "session" or "window": each means several things here.
  Take the term from [`GLOSSARY.md`](GLOSSARY.md).
- Env vars: `.env.example` is the authoritative list.

## Invariants

Break one and the product reports wrong numbers or leaks access, with no error. Each
line is the rule; the reason and the detail are in the document its heading names.

### Numbers: [`docs/usage-math.md`](docs/usage-math.md)

1. Never `SUM` raw `usage_event` rows: a streamed reply writes several. Fold through
   `lib/data.ts::FOLD_KEY` and `lib/data.ts::FOLD_ORDER` in SQL, `foldEvents()` in memory.
   A new query copies that shape and invents no tie-break. Rows are stored through
   `insertUsage()` only: it forgets the folded days a late row lands in.
2. The 5h and weekly percentages are Anthropic's, never computed here. The server only
   splits them: each rise goes to the groups that worked during it, weighted by cost
   (`splitByShare()`). Token counts are display only.
3. List prices are the fallback weight. A calibration is kept only when it beats them on
   rises it was not fitted to. The fit and the split read one series (`mergePoints()`,
   `anchorTs()`), and every consumer of a split uses the same weights.
4. Everything limit-shaped is per Anthropic account, never per user. A usage row keeps
   the account and the group stamped on it at ingest: read `usage_event.claude_account_id`
   and `lib/data.ts::GROUP_ID`, never the device's account or group of today.
5. A group's percentage is its share read against its slice (`slottedGroups()`), uncapped
   past 100%. A watch-only group holds no slice, and its usage comes off the top.

### Access: [`docs/architecture.md`](docs/architecture.md)

6. A device token is stored as SHA-256 only and shown once. Every collector endpoint
   runs `authenticateDevice()`, then `deviceWithinLimit()` and answers 402 when it fails.
7. A trust boundary reads its body with `readJsonCapped()` and an arktype schema. Every
   free-form string has a ceiling: it lands in Postgres verbatim.
8. Admin is the `ADMIN_EMAILS` env list, never a column, and every admin route checks it
   again on the server. The server confirms no address, so sign-up refuses an admin
   address and better-auth's email change stays off. A viewer (`user_settings.viewer_of`)
   reads its owner's data through `requireUser()`, which refuses it every method but `GET`:
   a route that writes is never a `GET`, and `requireAdmin()` never goes through it.
9. There are no plans and no payments. A user has no device limit until an admin sets
   one (`deviceLimit()`).
10. Pool tokens never leave the server. `claude_account.oauth_sealed` is read only in
    `lib/pool-oauth.ts`, and a loader maps `poolAccounts()` rows to plain fields before
    it returns them.
11. One server instance. Rate limits, the promise cache, the closed usage, the reset push
    sweep and the pool's pins and token refreshes live in the process. Add a shared store before a
    second replica.

### Collector: [`docs/collector.md`](docs/collector.md)

12. Only `login --endpoint` chooses the server a collector reports to (`endpoint()`). No
    env var and no other command may: the request carries the device token and a log of
    what the machine works on. The web app prints the flag on every origin but the hosted
    one (`installCommands()`).
13. `usagefleet guard` fails open: offline, a timeout, junk JSON or an old server lets
    the prompt through. Only `blocked: true` or a missing device token refuses it.

## Blast radius

- `main` takes pull requests only, each with a green `check` (`.github/workflows/ci.yml`):
  a repository ruleset refuses anything else from anyone, admins and workflows included,
  so a workflow that commits to `main` fails. A pull request someone other than the owner
  opened also needs the owner's review (`.github/CODEOWNERS`).
- A merge to `main` publishes `@usagefleet/cli` to npm (`.github/workflows/release.yml`),
  and installed collectors pull it within six hours. No review gate follows the merge, so
  the collector must keep working against an older server. The job that publishes runs in
  the `npm` environment, which takes `main` only, and checks out nothing: a step that runs
  the repository's code belongs in the `build` job before it.
- A merge to `main` publishes the server image (`.github/workflows/image.yml`), which
  self-hosted servers pull.
- Migrations run when the container starts. A bad one takes the app down with it.
- `docker compose down -v` drops the `pgdata` volume: all usage history.

## Conventions

- Usage math is pure functions in `packages/shared/src/usage/`, each with a vitest test.
  Routes and components call it and never reimplement it.
- Style is enforced, not debated: `bun run format`, `bun run lint`.
- Comments say why, not what. Fix or delete the comment above code you change.
- A document cites code the way [`docs/README.md`](docs/README.md), "Write a document",
  says. `bunx vitest run docs` in `packages/shared` fails on a citation that is gone.
- Before reporting a change done, run the "Check a change" list that ends its area
  document, then "Ship" in [`docs/recipes.md`](docs/recipes.md).
