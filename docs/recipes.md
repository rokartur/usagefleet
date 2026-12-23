# Recipes

Steps that are the same in every area. Each list ends with the check that fails when a
step was missed. The reasons are in the area documents; [README.md](README.md) says which
one a change reads.

## Start a task

1. Branch from `main`. Never commit on `main`: a push to it publishes the collector and
   the server image ([`AGENTS.md`](../AGENTS.md), "Blast radius").
2. `bun install`, then `bun run build` once: `apps/web` typechecks only after the router
   plugin wrote `src/routeTree.gen.ts`.
3. Find the row of your change in [README.md](README.md), "Change touches, read", and
   read its document before the first edit.

## Add a page that loads data

1. Query body: a function in `apps/server/src/lib/data.ts` that takes the user id. A
   query over `usage_event` follows "Add a query over usage rows" below.
2. Route: a `.get()` on `userWebRoutes` in `apps/server/src/modules/web.ts`, or on
   `adminWebRoutes` in `apps/server/src/modules/admin.ts`. `userModule()` and
   `adminModule()` already resolved the session, so the handler reads `user`.
3. Page: a file under `apps/web/src/routes/_dash/` whose loader is
   `unwrap(api.<route>.get())`. The return type follows the server's through Eden; do not
   declare it a second time.
4. Strings: "Add a UI string" below.

Check: `bun run typecheck`. A route the client calls and the server lacks is a type error.

## Add a mutation

1. Function in `apps/server/src/lib/actions.ts` that takes `(user, formData)`. Every
   write names the user id in its `where`: the id in the form is the browser's claim, not
   proof of ownership.
2. Every free-form string gets a ceiling before it reaches Postgres: `safeName()` for a
   form field, an arktype schema such as `apps/server/src/lib/actions.ts::deviceInput`
   for a JSON body.
3. Route: `.post(path, FORM, ...)` in `apps/server/src/modules/web.ts`.
4. Client: one `formAction()` line in `apps/web/src/lib/actions.ts`, rendered by
   `ActionForm()`, or by `ConfirmAction()` when it cannot be undone.

Check: `bun run typecheck`, then post the form once as a second user against the first
user's row id and see it change nothing.

## Add a query over usage rows

1. Read [usage-math.md](usage-math.md), "Fold before you sum".
2. Copy the shape of a query in `apps/server/src/lib/data.ts` that folds through
   `lib/data.ts::FOLD_KEY` and orders by `lib/data.ts::FOLD_ORDER` (which ranks by
   `lib/data.ts::ROW_TOTAL`). Never `SUM` raw rows and never invent a tie-break.
3. A row's group is `lib/data.ts::GROUP_ID`, its account is
   `usage_event.claude_account_id`. Never join to the device's group or account of today.
4. Filter by `user_id` and a `ts` range: that pair is the index a dashboard query rides.
5. On a page or a poll, do not fold a finished period again on every request:
   [usage-math.md](usage-math.md), "A finished period is folded once".

Check: `cd apps/server && bunx vitest run`. For a query on a hot page, also the bench in
[`loadtest/README.md`](../loadtest/README.md).

## Change the schema

1. Edit `apps/server/src/db/schema.ts`. `apps/server/src/db/auth-schema.ts` is
   better-auth's and is regenerated, never edited.
2. `bun run db:generate`, then read the SQL it wrote under `apps/server/drizzle/`.
3. The migration runs when the container starts, before the server takes a request, and
   on self-hosted servers nobody watches. So: a new column is nullable or has a default,
   nothing is dropped in the same release that stops reading it, and a backfill over
   `usage_event` is batched.
4. `bun run db:migrate` against the local database, then start the server.
5. Commit the schema and the generated SQL together.

Check: `bun run db:generate` a second time writes no file.

## Add or change a collector endpoint

1. Read [architecture.md](architecture.md), "Ingest API contract".
2. Handler in `apps/server/src/modules/v1/`, mounted in `apps/server/src/index.ts`.
3. First three lines, in this order: `authenticateDevice()`, `deviceWithinLimit()` and a
   402 when it fails, `readJsonCapped()` with an arktype schema in which every string has
   a ceiling.
4. A collector updates itself within six hours, a self-hosted server when its owner pulls.
   So both directions hold: a new field is optional on the server, and the collector
   treats an old server's answer (a 404, a missing field) as "feature absent", never as
   an error that stops the watch loop.
5. The collector's side goes through `apps/cli/src/uploader.ts`.

Check: `cd apps/server && bunx vitest run` and `cd apps/cli && bunx vitest run`.

## Add a collector command or setting

1. Command: a `case` in `main()` of `apps/cli/src/index.ts` and a row in
   `apps/cli/src/completion.ts::commands`, which feeds `help`, the completion scripts and
   the typo suggestion.
2. Setting: resolve it in `loadConfig()` as env, then file, then default. No setting may
   choose the server: only `login --endpoint` does.
3. No runtime dependency, no Bun API, relative imports end in `.js`.
4. Document it in [`apps/cli/README.md`](../apps/cli/README.md), and in
   [collector.md](collector.md) when it changes how the collector works inside.

Check: `cd apps/cli && bunx vitest run && bunx tsc --noEmit`.

## Add a UI string

1. Add the key to the `en` and the `pl` object of one namespace file under
   `packages/shared/src/messages/`. The key set of `en` is the type, so a key missing
   from `pl` or misspelled at a call site is a type error.
2. Read it with `useTranslations('<namespace>')`. A number or a date goes through
   `packages/shared/src/format.ts`, never string concatenation.
3. A message with tags renders through `t.rich` and gets a row in `RICH` of
   `packages/shared/src/i18n-messages.test.ts`: a tag the component does not supply shows
   only when that message is formatted.

Check: `bun run typecheck` and `cd packages/shared && bunx vitest run i18n`.

## Ship

1. `bun run format`, `bun run lint`, `bun run test`, `bun run typecheck`, and
   `cd apps/cli && bunx tsc --noEmit`. `.github/workflows/ci.yml` runs the same on every
   pull request.
2. A document that cites code you renamed fails `bunx vitest run docs` in
   `packages/shared`: fix the document, not the test.
3. One Conventional Commit per logical change: `type(scope): imperative subject`.
4. Open a pull request against `main`. A merge that touches `apps/cli` reaches every
   installed collector within six hours, with no gate after the merge.
