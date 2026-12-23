# loadtest

Times every query the web app runs on a request or job path against local Postgres seeded at
production's shape, one dimension multiplied at a time, and fits how each grows.

Never points at a shared database: `cells.ts` refuses any `LOADTEST_PG` host other than localhost.

## Run

```sh
docker run -d --name usagefleet-loadtest-db -p 127.0.0.1:5434:5432 -e POSTGRES_PASSWORD=loadtest \
  -v ~/loadtest-pgdata:/var/lib/postgresql postgres:18-alpine \
  -c shared_buffers=128MB -c work_mem=4MB -c effective_cache_size=4GB -c maintenance_work_mem=64MB \
  -c random_page_cost=4 -c max_connections=100 \
  -c shared_preload_libraries=auto_explain -c auto_explain.log_analyze=on -c auto_explain.log_buffers=on \
  -c auto_explain.log_nested_statements=on -c logging_collector=on -c log_destination=jsonlog -c log_directory=log \
  -c max_wal_size=8GB -c checkpoint_timeout=30min
loadtest/run.sh before                       # seeds and benches every cell
LT_SRC=<tree>/apps/server/src loadtest/run.sh after   # benches the same cells against another tree
bun loadtest/analyze.ts                      # results/summary.json: medians, p95, exponents, speedups
bun loadtest/http.ts events_density 10       # a minute of tabs and devices at once against a real server
```

One cell by hand: `bun loadtest/seed.ts devices 100`, then
`LT_DIM=devices LT_SCALE=100 LT_PHASE=before bunx vitest run -c loadtest/vitest.config.ts`.
`LT_RUNS` (default 30) and `LT_ONLY=<case>,<case>` narrow a run. Samples land in
`results/samples.jsonl`, one plan per case per cell (auto_explain, nested statements) in
`results/plans/<phase>/<cell>/`.

## Baseline (production, read-only, 2026-12-03)

PostgreSQL 18.6, `shared_buffers` 128 MB, `work_mem` 4 MB, `effective_cache_size` 4 GB, `jit` on.

| table | rows | fan-out |
| --- | --- | --- |
| usage_event | 1,932,843 (1.6 GB) | per user up to 456k; 114 days on the largest |
| limit_change_point | 5,404 | up to ~800 per account |
| limit_sample | 1,735 | ~100 per account |
| claude_account | 18 | 1 to 6 per user |
| devices | 52 | 2 to 15 per user |
| groups | 14 | 1 to 3 per user |
| session | 90 | |
| user | 9 | |

The seed (`seed.ts`) mirrors the six largest users, two small ones and one with no events.
`user_0` (456k events, 15 devices, 3 groups, 6 accounts) is the fat tenant every case reads.

## Dimensions

| dimension | what it multiplies | scales |
| --- | --- | --- |
| tenants | every user | 3, 10, 30 |
| events_history | the fat tenant's events and days (same density, longer history) | 3, 10, 30 |
| events_density | the fat tenant's events in the same days | 3, 10, 30 |
| devices | devices per user | 10, 100, 1000 |
| groups | groups per user | 10, 100, 1000 |
| accounts | Claude accounts per user | 10, 100, 1000 |
| change_points | limit_change_point per account | 10, 100, 1000 |
| limit_samples | limit_sample per account | 10, 100, 1000 |

Not run: row-heavy dimensions at 100x (110 GB, over 2 h of seeding per cell) and 1000x (1.1 TB).

## Cases

Budgets (p95, `analyze.ts`): guard, report and ingest 100 ms; getLiveDashboards 300 ms; dashboard
loaders 1 s; jobs 1 s.

| case | path | app code |
| --- | --- | --- |
| guard GET /api/v1/limits | every prompt on every device | `modules/v1/limits.ts` |
| report POST /api/v1/limits | collector, every few minutes | `modules/v1/limits.ts` |
| ingest POST /api/v1/usage (100 records) | collector upload | `modules/v1/usage.ts` |
| dashboard getDashboardOverview | the admin's per-user view and a dashboard tab opened before the split, every 60 s per tab | `lib/data.ts` |
| getLiveDashboards | 5 s poll, dashboard loader | `lib/data.ts` |
| getHistory | dashboard analysis, every 5 min per tab | `lib/data.ts` |
| getWindowHistory (all accounts) | dashboard analysis, every 5 min per tab | `lib/data.ts` |
| cold getLiveDashboards, getHistory, getWindowHistory | the first read after a restart, a regroup or an idle hour | `lib/closed-usage.ts` |
| listAccountViews, listDevices, listGroups | dashboard pages | `lib/data.ts` |
| job recalibrateAccount | after a limits report | `lib/data.ts` |
| job freezeClosedWindows | after a limits report | `lib/data.ts` |
| job sendDueResetPushes | sweep | `lib/reset-push.ts` |

In-process caches (`createPromiseCache`) are bypassed so every run reaches Postgres. Excluded:
admin panel and account pages (flat queries over tiny tables), auth (better-auth).
