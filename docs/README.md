# Documents

[`AGENTS.md`](../AGENTS.md) holds the rules that are true in every area. Each file here
goes one level deeper into one area: what is where, why, the invariants, and the checks
that fail on a mistake. The words UsageFleet gave its own parts are in
[`GLOSSARY.md`](../GLOSSARY.md). Every path and function these files cite is checked by
`packages/shared/src/docs.test.ts`.

## Change touches, read

Find the row of the code you are about to change and read its file before the first
edit. A change that crosses two rows reads both.

| The change touches | Read |
| --- | --- |
| A step that is the same in every area: start a task, add a route, a mutation, a query, a migration, a command, a string, ship | [recipes.md](recipes.md) |
| `packages/shared/src/usage/`, `apps/server/src/lib/data.ts`, `apps/web/src/lib/stack-pool.ts`, a component that prints a percentage, a cost or a token count | [usage-math.md](usage-math.md) |
| `apps/server/src/modules/v1/usage.ts`, `apps/server/src/modules/v1/limits.ts`, `apps/server/src/lib/device-auth.ts`, `apps/server/src/lib/device-limit.ts`, `apps/server/src/lib/device-token.ts`, `apps/server/src/lib/rate-limit.ts`: what a collector sends and what it gets back | [architecture.md](architecture.md), "Ingest API contract"; [collector.md](collector.md) for the other end |
| `apps/server/src/modules/v1/pool-messages.ts` and its siblings, `apps/server/src/lib/pool.ts`, `apps/server/src/lib/pool-oauth.ts`, `apps/server/src/lib/chat-completions.ts`, `apps/server/src/lib/cli-version.ts`, `packages/shared/src/usage/pool.ts` | [architecture.md](architecture.md), "Account pool" |
| `apps/server/src/lib/auth.ts`, `apps/server/src/lib/accounts.ts`, `apps/server/src/lib/flags.ts`, `apps/server/src/lib/session.ts`, `apps/server/src/modules/admin.ts`: sign-in, sessions, the admin panel | [architecture.md](architecture.md), "Auth and device limits" |
| `apps/server/src/db/`, `apps/server/drizzle/`, `apps/server/src/scripts/`: a table, a column, a migration | [architecture.md](architecture.md), "Data model"; [recipes.md](recipes.md), "Change the schema" |
| `apps/server/src/modules/web.ts`, `apps/server/src/modules/dashboard.ts`, `apps/server/src/modules/spa.ts`, `apps/server/src/lib/web-module.ts`, `apps/server/src/lib/actions.ts`, `apps/server/src/lib/reset-push.ts`, `apps/server/src/index.ts` | [architecture.md](architecture.md), "API server" |
| `apps/web/src/routes/`, `apps/web/src/components/`, `apps/web/src/hooks/`, `apps/web/src/lib/`, `apps/web/src/styles/` | [architecture.md](architecture.md), "Web client"; "Libraries that are not what you know" below |
| `packages/shared/src/messages/`, `packages/shared/src/i18n.ts`: a string a user reads | [recipes.md](recipes.md), "Add a UI string" |
| `apps/cli/src/`, `apps/cli/macos/` | [collector.md](collector.md); [`apps/cli/README.md`](../apps/cli/README.md) too when a command, a flag, an env var or a printed message changes |
| `.github/workflows/`, `apps/server/Dockerfile`, `docker-compose.yml`, `.env.example` | [`AGENTS.md`](../AGENTS.md), "Blast radius"; [`README.md`](../README.md) for what a self-hoster runs |
| `loadtest/` | [`loadtest/README.md`](../loadtest/README.md) |

## Reuse before adding

Before you write a helper, look for its home here. Each row is the one place the project
already does the thing; a second copy drifts from the first. A row reads
`<path>::<name>`, the path under the workspace its heading names.

### Server, under `apps/server/src/`

| Need | Home |
| --- | --- |
| Answer with a status and a message | throw `lib/session.ts::httpError`; the app answers `{ error }` |
| A web route that needs a session, or an admin | `lib/web-module.ts::userModule`, `lib/web-module.ts::adminModule` |
| Authenticate a device token, rate limit included | `lib/device-auth.ts::authenticateDevice`, then `lib/device-limit.ts::deviceWithinLimit` |
| Read a JSON body at a device endpoint | `lib/rate-limit.ts::readJsonCapped` with an arktype schema |
| Mint or hash a device token | `lib/device-token.ts::generateDeviceToken`, `lib/device-token.ts::hashToken` |
| Rate-limit a key, read the client address | `lib/rate-limit.ts::rateLimit`, `lib/rate-limit.ts::clientIp` |
| Hand a request to better-auth | `lib/rate-limit.ts::withoutForgedIp`: its throttle believes a lone `X-Forwarded-For` |
| Fold usage rows in SQL | `lib/data.ts::FOLD_KEY`, ordered by `lib/data.ts::FOLD_ORDER` (it ranks by `lib/data.ts::ROW_TOTAL`) |
| The group of a usage row | `lib/data.ts::GROUP_ID` |
| Store usage rows | `lib/data.ts::insertUsage`, the only writer |
| The folded messages of the last week, daily aggregates | `lib/data.ts::recentEvents`, `lib/data.ts::dailyRows` |
| Answer megabytes of rows | `lib/web-module.ts::answerPlainJson` |
| The groups of a split, enforced blocking applied | `lib/data.ts::loadSplitGroups` |
| Which groups hold a slice, and a share read against it | `lib/data.ts::slottedGroups`, `lib/data.ts::groupBudgetPct` |
| Split an official percentage across groups | `lib/data.ts::splitByShare` |
| The accounts a device counts against | `lib/data.ts::withAccountIds` |
| Start of the open window | `lib/data.ts::windowStartOf` |
| The `user_settings` row, created when missing | `lib/data.ts::ensureSettings` |
| A user's device cap | `lib/device-limit.ts::deviceLimit` |
| Collapse concurrent identical loads | `lib/promise-cache.ts::createPromiseCache` |
| Is this address an admin, is sign-up open | `lib/flags.ts::isAdminEmail`, `lib/flags.ts::signupEnabled` |
| A fresh access token of a pooled account | `lib/pool-oauth.ts::poolAccessToken` |

### Shared, under `packages/shared/src/`

| Need | Home |
| --- | --- |
| Fold events in memory, sum folded tokens | `usage/fold.ts::foldEvents`, `usage/fold.ts::sumTokens`, `usage/fold.ts::billableTokens` |
| Price tokens at list prices | `usage/pricing.ts::costUsd`, `usage/pricing.ts::costBuckets` |
| Price tokens with an account's calibration | `usage/calibration.ts::weightedCost` |
| Place an event against a rise | `usage/calibration.ts::anchorTs` |
| Merge change points, cut the series at an early reset | `usage/limits.ts::mergePoints`, `usage/limits.ts::sinceEarlyReset` |
| Is a limits reading too old to block on | `usage/limits.ts::LIMITS_STALE_MS` |
| Past window boundaries | `usage/window.ts::windowSpans` |
| A model's display name, whether it counts against a limit | `usage/models.ts::modelLabel`, `usage/models.ts::countsAgainstLimit` |
| A pooled account's label, the provider of a model | `usage/pool.ts::accountLabel`, `usage/pool.ts::providerFor` |
| Print tokens, a percentage, dollars, a relative time | `format.ts::formatTokens`, `format.ts::formatPct`, `format.ts::formatUsd`, `format.ts::formatRelative` |
| The site's origin, hosted or self-hosted | `site.ts::siteUrl`, `site.ts::isHosted` |
| The install command a page shows | `install-command.ts::installCommands` |
| The locale of a request | `i18n.ts::requestLocale` |

### Web client, under `apps/web/src/`

| Need | Home |
| --- | --- |
| Load data in a route | `lib/api.ts::api` inside `lib/api.ts::unwrap` |
| Post a form | `lib/api.ts::formAction`, named in `lib/actions.ts`, rendered by `components/ActionForm.tsx::ActionForm` |
| A confirm-then-run button for an irreversible action | `components/ConfirmAction.tsx::ConfirmAction` |
| A toast around a promise | `lib/toast.ts::toastPromise` |
| Re-run the route's loaders on a timer | `components/AutoRefresh.tsx::AutoRefresh` |
| The usage history and past windows, loaded after the page | `hooks/use-analysis.ts::useAnalysis` |
| A number, a panel, a group's bar | `components/usage-ui.tsx::Num`, `components/usage-ui.tsx::Section`, `components/usage-ui.tsx::PANEL`, `components/usage-ui.tsx::UsageBar` |
| Usage over a period, cut by group, model, device or source | `lib/usage-view.ts::usageView`, drawn by `components/dashboard/UsageTrend.tsx::UsageTrend` |
| "42m ago", a countdown to a reset | `components/RelativeTime.tsx::RelativeTime`, `components/ResetCountdown.tsx` |
| A group color | `lib/group-colors.ts::GROUP_COLORS` |
| Any other control | `@rokartur/ui`, see below |

### Collector, under `apps/cli/src/`

| Need | Home |
| --- | --- |
| Write a file that must survive a crash | `atomic-write.ts::writeFileAtomic` |
| Read or change the stored state | `store.ts::readStore`, `store.ts::updateStore` |
| Resolve a setting: env, then file, then default | `config.ts::loadConfig` with `config.ts::positiveNumber`, `config.ts::flagOff` |
| The server to talk to | `config.ts::endpoint` |
| The device token for an account | `config.ts::tokenFor` |
| A path inside Claude Code's config dir | `paths.ts::claudeConfigDir` and its siblings |
| Send usage or limits with retry and backoff | `uploader.ts::uploadBatch`, `uploader.ts::postLimits` |
| Print to the terminal | `ui.ts::step`, `ui.ts::warn`, `ui.ts::fail`, `ui.ts::row` |
| A desktop notification | `notify.ts::sendNotification` |
| A command in `help` and in the completion scripts | `completion.ts::commands` |

## Libraries that are not what you know

A model knows the stock library and the usual stack. This project differs here.

| Library | What differs | Read |
| --- | --- | --- |
| `@rokartur/ui` | Private, on GitHub Packages. Import `@rokartur/ui/<id>` and add `@import '@rokartur/ui/sources/<id>.css'` to `apps/web/src/styles/globals.css`, or the control renders unstyled. Docs per item: `node_modules/@rokartur/ui/components/ui/<id>.md`. One control it lacks stays app code: `components/activity-heatmap.tsx` (fractional values, localized). Installing needs a `read:packages` token for `npm.pkg.github.com` in `~/.npmrc`; Docker takes it as the `NPM_TOKEN` BuildKit secret, CI from the `NPM_TOKEN` repo secret. Self-hosters never build: `docker-compose.yml` pulls the image `.github/workflows/image.yml` publishes. | [`CONTRIBUTING.md`](../CONTRIBUTING.md) |
| TanStack Router | A Vite SPA with file-based routes, not TanStack Start: no server functions, no SSR. A loader calls the API. `src/routeTree.gen.ts` is generated and gitignored, so a fresh clone typechecks only after one `bun run build`. | [architecture.md](architecture.md), "Web client" |
| Elysia and Eden | Web routes answer through seroval, not plain JSON, so a `Date` or `undefined` reaches the browser as itself; `apps/web/src/lib/api.ts` decodes it. A form post is read with `request.formData()` under `parse: 'none'`. The web client imports only types from the server. | [architecture.md](architecture.md), "API server" |
| React | React 19 with the React Compiler, which memoizes. A hand-written `useMemo` or `useCallback` needs a reason the compiler cannot see. | |
| arktype | The validator at every trust boundary, not zod: `type({ name: 'string <= 256' })`. | [architecture.md](architecture.md), "Ingest API contract" |
| better-auth | Email or username and password only. The server sends no mail, so there is no verification, no reset link and no OAuth provider. `apps/server/src/db/auth-schema.ts` is generated: regenerate it, never edit it. | [architecture.md](architecture.md), "Auth and device limits" |
| Drizzle | Migrations are generated by `bun run db:generate` and applied when the container starts. Never write or edit one by hand. | [recipes.md](recipes.md), "Change the schema" |
| vitest | Tests run under vitest (`bunx vitest run <name>` in a workspace), not `bun test`. | |
| oxlint and oxfmt | Not ESLint and Prettier: `bun run lint`, `bun run format`. Markdown and YAML are not formatted and stay hand-wrapped. | |
| Node in `apps/cli` | The collector has zero runtime dependencies and runs on Node 20: no Bun API, no npm package, relative imports end in `.js`. | [collector.md](collector.md) |

## Write a document

- A document holds what the code cannot show: why, the invariant, the trap, the order of
  steps. A list of files that `ls` gives, or a sentence that repeats a function's name,
  does not belong.
- Most changes need no change here. Before adding a paragraph, name what the next reader
  would get wrong without it; if reading the code answers that, leave it out.
- When a documented decision or constraint changes, rewrite or remove its text. Never
  append a second account next to the old one.
- Cite code so the test can check it: a path in backticks, from the repo root or from the
  `src` of the workspace the section names; a function as `name()`; a constant or a type
  as `<path>::<NAME>`. Never a line number: it is wrong after the next edit.
- A rule the code does not enforce starts with **Invariant:** and says what breaks.
- No state of the work ("not done yet", a plan) and no counts of files, lines or tests.
  Nothing checks them and they are stale in a week.
- Use the words of [`GLOSSARY.md`](../GLOSSARY.md) as defined there.
- An area document ends with `## Check a change`: the narrowest commands that fail on a
  mistake in the area.
- A new document gets a row in "Change touches, read". A new shared helper gets a row in
  "Reuse before adding".
- [`AGENTS.md`](../AGENTS.md) is loaded into every session, so it stays a list of rules
  and pointers. The reason behind a rule lives in the area document.
- Then run `bunx vitest run docs` in `packages/shared`.
