# Contributing

## Setup

```bash
docker run -d --name usagefleet-db -e POSTGRES_DB=app -e POSTGRES_USER=app \
  -e POSTGRES_PASSWORD=app -p 127.0.0.1:5432:5432 postgres:19-alpine
cp .env.example .env   # one .env at the repo root serves compose and dev
bun install
git config core.hooksPath .githooks   # pre-commit runs lint + format check
bun run db:migrate
bun run dev            # http://localhost:3000
```

Workspaces, one lockfile: `apps/server` (Elysia + better-auth + Drizzle +
Postgres, `@usagefleet/server`), `apps/web` (the browser client: Vite, React 19 with
the React Compiler, TanStack Router), `packages/shared` (usage math, messages) and
`apps/cli` (`@usagefleet/cli`, zero runtime deps,
Node ≥ 20). Bun is the package manager; do not add a `package-lock.json`.

## Before you open a PR

```bash
bun run format   # oxfmt: tabs, single quotes, no semicolons, 120 cols
bun run lint     # oxlint
bun run test     # usage math + collector unit tests

bun run typecheck                  # server, shared and web; ci.yml gates every PR on it
cd apps/cli && bunx tsc --noEmit   # release.yml also gates every npm publish on this
```

`apps/web`'s typecheck needs `src/routeTree.gen.ts`, which is gitignored and
written by the router's vite plugin, so run `bun run dev` or `bun run build` once
after a fresh clone.

Commits are Conventional Commits: `type(scope): imperative subject`, where type
is one of feat, fix, refactor, perf, test, docs, chore, build, ci. One commit =
one logical change.

## What to know before changing things

- [`AGENTS.md`](AGENTS.md): the invariants, in short form. They are the part
  that silently produces wrong numbers when broken.
- [`docs/README.md`](docs/README.md): which document to read for the code you
  change, the helpers that already exist, and how to write a document.
- [`docs/recipes.md`](docs/recipes.md): the steps for a route, a mutation, a
  query, a migration, a collector command and a UI string.
- [`GLOSSARY.md`](GLOSSARY.md): what account, limit, session and window mean here.

A document cites code by path and name, and `packages/shared/src/docs.test.ts`
fails when a cited file or function is gone. Rename code, fix its document.

Usage math lives in `packages/shared/src/usage/` as pure functions with vitest
cover; routes and components read it, never reimplement it. New math needs a
test. UI controls come from `@rokartur/ui`, a private package on GitHub Packages:
`bun install` needs a token with `read:packages` and access to the package in `~/.npmrc`
(`//npm.pkg.github.com/:_authToken=<token>`).

Schema change: edit `apps/server/src/db/schema.ts`, run `bun run db:generate`,
commit the generated SQL under `apps/server/drizzle/`. Migrations run at container
boot, so a bad one takes the app down with it.

## Blast radius

Every push to `main` publishes `@usagefleet/cli` to npm, and installed
collectors pull it within six hours — CLI changes reach user machines without a
review gate. Treat `apps/cli` accordingly: it must keep working against an old
server, and `usagefleet guard` must fail open.

## License

By contributing you agree that your work ships under the GPL-3.0-or-later terms
in [`LICENSE`](LICENSE).
