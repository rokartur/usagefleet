// Seeds one cell database: the repo's migrations, then a fixture shaped on production's
// counts (2026-12-03), with one dimension multiplied. Usage: bun loadtest/seed.ts <dimension> <scale>
import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'
import { cellDb, cellUrl, DIMENSIONS, serverUrl } from './cells'

const [dimension, scaleArg] = process.argv.slice(2)
const scale = Number(scaleArg)
if (!DIMENSIONS.includes(dimension) || !(scale >= 1)) {
	throw new Error(`usage: seed.ts <${DIMENSIONS.join('|')}> <scale>`)
}

// One row per production user, largest first. u0 is the fat tenant every query targets.
// events/days from usage_event per user; msg_ratio = distinct messages / rows.
const PROFILES = [
	{ events: 456_000, days: 114, devices: 15, groups: 3, accounts: 6, cwds: 1444, msgRatio: 0.99, merges: 164 },
	{ events: 422_000, days: 66, devices: 8, groups: 2, accounts: 3, cwds: 900, msgRatio: 0.67, merges: 5 },
	{ events: 343_000, days: 75, devices: 6, groups: 2, accounts: 3, cwds: 600, msgRatio: 0.56, merges: 0 },
	{ events: 305_000, days: 62, devices: 5, groups: 1, accounts: 2, cwds: 500, msgRatio: 0.68, merges: 0 },
	{ events: 204_000, days: 290, devices: 4, groups: 1, accounts: 1, cwds: 400, msgRatio: 0.48, merges: 0 },
	{ events: 200_000, days: 51, devices: 4, groups: 1, accounts: 1, cwds: 275, msgRatio: 0.81, merges: 0 },
	{ events: 1000, days: 30, devices: 3, groups: 1, accounts: 1, cwds: 20, msgRatio: 0.7, merges: 0 },
	{ events: 1000, days: 30, devices: 2, groups: 1, accounts: 1, cwds: 20, msgRatio: 0.7, merges: 0 },
	{ events: 0, days: 1, devices: 1, groups: 1, accounts: 0, cwds: 1, msgRatio: 1, merges: 0 },
]
// Production: 5404 change points over 18 accounts, up to ~800 on a busy one (8-day retention), ~100 limit samples per account.
const POINTS_PER_ACCOUNT = 300
const SAMPLES_PER_ACCOUNT = 100

const s = (dim: string) => (dimension === dim ? scale : 1)
const users = PROFILES.flatMap((p, i) =>
	Array.from({ length: s('tenants') }, (_, k) => {
		const fat = i === 0 && k === 0
		return {
			...p,
			u: k * PROFILES.length + i,
			events: fat ? p.events * s('events_history') * s('events_density') : p.events,
			days: fat ? p.days * s('events_history') : p.days,
			devices: Math.max(p.devices * s('devices'), p.accounts * s('accounts')),
			groups: p.groups * s('groups'),
			accounts: p.accounts * s('accounts'),
			merges: p.merges * s('project_merges'),
		}
	}),
)

const admin = postgres(serverUrl(), { max: 1, onnotice: () => null })
const name = cellDb(dimension, scale)
await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`)
await admin.unsafe(`CREATE DATABASE ${name}`)
await admin.end()

const sql = postgres(cellUrl(dimension, scale), { max: 1, onnotice: () => null })
await migrate(drizzle(sql), { migrationsFolder: new URL('../apps/server/drizzle', import.meta.url).pathname })

const started = Date.now()
const step = async (label: string, query: string) => {
	const t = Date.now()
	await sql.unsafe(query)
	console.log(`${label}: ${((Date.now() - t) / 1000).toFixed(1)}s`)
}

await sql.unsafe(
	`CREATE UNLOGGED TABLE lt_user (u int PRIMARY KEY, id text, events bigint, days numeric, devices int, groups int, accounts int, cwds int, msg_ratio float8, merges int)`,
)
await sql`INSERT INTO lt_user ${sql(
	users.map(x => ({
		accounts: x.accounts,
		cwds: x.cwds,
		days: x.days,
		devices: x.devices,
		events: x.events,
		groups: x.groups,
		id: `user_${x.u}`,
		merges: x.merges,
		msg_ratio: x.msgRatio,
		u: x.u,
	})),
)}`

await step(
	'users',
	`
	INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
	  SELECT id, id, id || '@lt.test', true, now() - interval '400 days' + u * interval '1 minute', now() FROM lt_user;
	INSERT INTO user_settings (user_id) SELECT id FROM lt_user;
	INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at)
	  SELECT 'acc_' || u, id, 'credential', id, now(), now() FROM lt_user;
	INSERT INTO session (id, token, expires_at, user_id, created_at, updated_at)
	  SELECT 'ses_' || u || '_' || k, md5(u || '-' || k), now() + interval '7 days', id, now(), now()
	  FROM lt_user, generate_series(1, 10) k;
	INSERT INTO subscription (id, plan, reference_id, status, period_start, period_end)
	  SELECT 'sub_' || u, 'fleet', id, 'active', now() - interval '10 days', now() + interval '20 days' FROM lt_user WHERE u % 9 IN (0, 1);
	INSERT INTO groups (id, owner_id, name, color, watch_only, slice_weight, created_at)
	  SELECT 'g_' || u || '_' || g, id, 'Group ' || g, '#6366f1', g = 2, 1 + g % 2, now() - interval '400 days' + g * interval '1 second'
	  FROM lt_user, generate_series(0, groups - 1) g;
	INSERT INTO claude_account (id, user_id, ext_id, email, limit_source, five_hour_pct, seven_day_pct,
	    five_hour_resets_at, seven_day_resets_at, limits_reported_at, created_at, updated_at)
	  SELECT 'ca_' || u || '_' || a, id, 'ext_' || u || '_' || a, 'acct' || a || '@lt.test', 'sub', 40 + a % 50, 30 + a % 50,
	    now() + interval '3 hours', now() + interval '3 days', now(), now() - interval '400 days' + a * interval '1 second', now()
	  FROM lt_user, generate_series(0, accounts - 1) a;
	INSERT INTO devices (id, user_id, group_id, claude_account_id, name, token_hash, token_prefix, created_at, last_seen_at, revoked, os, hostname)
	  SELECT 'd_' || u || '_' || d, id, 'g_' || u || '_' || (d % groups), CASE WHEN accounts > 0 THEN 'ca_' || u || '_' || (d % accounts) END,
	    'Device ' || d, encode(sha256(convert_to('lt-token-' || u || '-' || d, 'UTF8')), 'hex'), 'lt-token-' || u,
	    now() - interval '2000 days' + d * interval '1 second', now(), d % 10 = 9, 'mac', 'host-' || d
	  FROM lt_user, generate_series(0, devices - 1) d;
	INSERT INTO project_merge (user_id, path, name)
	  SELECT id, '/Users/developer/Developer/clients/project-' || k, 'merged-' || k / 8 FROM lt_user, generate_series(0, merges - 1) k;
	INSERT INTO push_subscription (endpoint, user_id, auth, p256dh, locale)
	  SELECT 'https://fcm.googleapis.com/lt/' || u || '/' || k, id, 'auth', 'p256dh', 'en' FROM lt_user, generate_series(1, 2) k WHERE u = 0;
`,
)

await step(
	'limit_change_point',
	`
	INSERT INTO limit_change_point (claude_account_id, user_id, "window", model, at, pct)
	  SELECT a.id, a.user_id, CASE WHEN i % 3 = 0 THEN '7d' ELSE '5h' END, '',
	    now() - interval '8 days' * (1 - i::float8 / n) + i * interval '1 millisecond', (i % 50) * 2
	  FROM claude_account a, (SELECT ${POINTS_PER_ACCOUNT * s('change_points')} AS n) c, generate_series(1, c.n) i;
`,
)

// 5h windows back from now on the 5-minute grid; the five that closed in the last day stay unfrozen so
// freezeClosedWindows and the reset push sweep have work.
await step(
	'limit_sample',
	`
	INSERT INTO limit_sample (claude_account_id, user_id, "window", window_start, peak_pct, split, reset_notified_at)
	  SELECT a.id, a.user_id, w.win,
	    to_timestamp(floor(extract(epoch FROM now() - k * w.len) / 300) * 300),
	    50 + (k * 7) % 50, CASE WHEN k BETWEEN 1 AND 5 THEN NULL ELSE '[]'::jsonb END,
	    CASE WHEN k BETWEEN 1 AND 5 THEN NULL ELSE now() END
	  FROM claude_account a,
	    (VALUES ('5h', interval '5 hours', 0.85), ('7d', interval '7 days', 0.15)) w(win, len, share),
	    generate_series(0, ceil(${SAMPLES_PER_ACCOUNT * s('limit_samples')} * w.share)::int - 1) k;
`,
)

// Indexes come off for the bulk insert and go back after, built from their own definitions.
const indexes = await sql<{ def: string; name: string }[]>`
	SELECT indexname AS name, indexdef AS def FROM pg_indexes WHERE tablename = 'usage_event' AND indexname <> 'usage_event_pkey'`
for (const i of indexes) {
	await sql.unsafe(`DROP INDEX ${i.name}`)
}
await sql.unsafe(`ALTER TABLE usage_event DROP CONSTRAINT usage_event_pkey`)
await sql.unsafe(`CREATE UNLOGGED TABLE lt_device AS
	SELECT u.u, d.idx, 'd_' || u.u || '_' || d.idx AS id,
	  'g_' || u.u || '_' || (d.idx % u.groups) AS group_id,
	  CASE WHEN u.accounts > 0 THEN 'ca_' || u.u || '_' || (d.idx % u.accounts) END AS account_id
	FROM lt_user u, generate_series(0, u.devices - 1) d(idx);
	CREATE INDEX ON lt_device (u, idx); ANALYZE lt_device`)

const MODELS = [
	'claude-opus-5-5',
	'claude-opus-5',
	'claude-fable-5-1',
	'claude-haiku-5-5',
	'claude-fable-5',
	'claude-fable-5-2',
	'claude-mythos-5-2',
	'claude-opus-4-7',
	'claude-opus-4-6',
	'claude-opus-4-8',
	'claude-sonnet-4-5-20250929',
	'<synthetic>',
]
// Skew: random()^k concentrates rows on the first devices, models and cwds, as in production.
// Rows are generated in time order, so the heap correlates with ts the way an append-only table does.
await sql.unsafe(`SET session_replication_role = replica`)
await step(
	'usage_event',
	`
	INSERT INTO usage_event (id, user_id, device_id, claude_account_id, group_id, uuid, message_id, request_id, model,
	    session_id, ts, input_tokens, output_tokens, cache_creation_tokens, cache_creation_5m_tokens,
	    cache_creation_1h_tokens, cache_read_tokens, service_tier, cwd, git_branch, claude_version, source, created_at)
	SELECT gen_random_uuid()::text, u.id, d.id, d.account_id, CASE WHEN r.r1 < 0.3 THEN d.group_id END,
	  gen_random_uuid()::text,
	  CASE WHEN r.r2 < 0.02 THEN NULL ELSE 'msg_01' || md5(u.u || '_' || floor(n * u.msg_ratio)::bigint) END,
	  'req_011C' || md5('r' || u.u || '_' || floor(n * u.msg_ratio)::bigint),
	  (ARRAY[${MODELS.map(m => `'${m}'`).join(',')}])[1 + floor(${MODELS.length} * r.r3 ^ 4)::int],
	  md5('s' || u.u || '_' || n / 300)::uuid::text,
	  now() - u.days * interval '1 day' * (1 - n::float8 / u.events),
	  floor(r.r4 * 40)::int, floor(r.r5 * 1500)::int, floor(r.r6 * 8000)::int,
	  CASE WHEN r.r6 < 0.9 THEN floor(r.r6 * 8000)::int END, CASE WHEN r.r6 < 0.9 THEN 0 END,
	  floor(r.r1 * 90000)::int, 'standard',
	  CASE WHEN r.r2 < 0.015 THEN NULL ELSE '/Users/developer/Developer/clients/project-' || floor(u.cwds * r.r5 ^ 3)::int END,
	  'feature/load-test-' || floor(r.r3 * 20)::int, '2.1.' || floor(r.r4 * 90)::int, 'cli', now()
	FROM lt_user u
	CROSS JOIN LATERAL generate_series(1, u.events) n
	CROSS JOIN LATERAL (SELECT random() + 0 * n AS r1, random() + 0 * n AS r2, random() + 0 * n AS r3,
	  random() + 0 * n AS r4, random() + 0 * n AS r5, random() + 0 * n AS r6, random() + 0 * n AS r7) r
	JOIN lt_device d ON d.u = u.u AND d.idx = floor(u.devices * r.r7 ^ 2)::int
`,
)
await sql.unsafe(`SET session_replication_role = DEFAULT`)
await step('usage_event pkey', `ALTER TABLE usage_event ADD CONSTRAINT usage_event_pkey PRIMARY KEY (id)`)
for (const i of indexes) {
	await step(i.name, i.def)
}
await sql.unsafe(`DROP TABLE lt_user; DROP TABLE lt_device`)
await step('vacuum analyze', `VACUUM ANALYZE`)

const counts = await sql`
	SELECT relname AS table, n_live_tup::bigint AS rows, pg_size_pretty(pg_total_relation_size(relid)) AS size
	FROM pg_stat_user_tables WHERE n_live_tup > 0 ORDER BY n_live_tup DESC`
console.table(counts)
console.log(`${name} seeded in ${((Date.now() - started) / 1000).toFixed(0)}s`)
await sql.end()
