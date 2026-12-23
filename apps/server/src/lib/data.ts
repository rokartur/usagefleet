import { randomUUID } from 'node:crypto'
import { roundTenth } from '@usagefleet/shared/format'
import {
	anchorTs,
	billableTokens,
	costBuckets,
	costForTokens,
	costUsd,
	countsAgainstLimit,
	EMPTY_TOTALS,
	filterByWindow,
	EARLY_RESET_DROP_PCT,
	fitCalibration,
	foldInto,
	LIMITS_STALE_MS,
	MERGE_INTERVAL_MS,
	mergePoints,
	modelBreakdown,
	modelLabel,
	monthKey,
	POOL_UUID_PREFIX,
	projectSession,
	refreshPrices,
	sinceEarlyReset,
	sumTokens,
	utcDay,
	weekWindowStart,
	weightedCost,
	windowSpans,
} from '@usagefleet/shared/usage'
import type {
	BucketWeights,
	Calibration,
	DailyAggRow,
	FoldedRecord,
	FrozenGroupSplit,
	ModelUsage,
	SessionProjection,
	TokenTotals,
	UsageRecord,
	WindowSpan,
} from '@usagefleet/shared/usage'
import { accountLabel, poolBudgetPct } from '@usagefleet/shared/usage/pool'
import type { PoolProvider } from '@usagefleet/shared/usage/pool'
import { and, asc, desc, eq, gte, isNull, lt, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { db } from '../db'
import {
	claudeAccounts,
	deviceAccounts,
	devices,
	groups,
	limitChangePoints,
	limitSamples,
	usageEvents,
	userSettings,
} from '../db/schema'
import type {
	ClaudeAccount as ClaudeAccountRow,
	Device,
	LimitWindow,
	PointWindow,
	StoredModelLimit,
} from '../db/schema'
import {
	closedUsage,
	DAY_MS,
	FOLD_REACH_MS,
	forgetAllClosedUsage,
	forgetClosedUsage,
	isClosed,
	SETTLED_MS,
} from './closed-usage'
import { visibleAccount } from './collector-domain'
import { createPromiseCache } from './promise-cache'
import { reserveRows } from './rate-limit'

// The logical-message fold key: (messageId, requestId) when present, else the
// row's own uuid. Prefixed so a uuid can never collide with a messageId pair.
// NULLIF mirrors foldEvents' truthiness check: ingest accepts messageId = '',
// and without it every ''-keyed row would collapse into one folded message here
// while the TS fold keys each by its own uuid.
// COLLATE "C": the key is only grouped, never shown, so byte order is enough and
// sorts ~40% faster than en_US on a 400k-row fold (measured, postgres:17).
const FOLD_TEXT = sql`(CASE WHEN NULLIF(${usageEvents.messageId}, '') IS NOT NULL THEN 'm:' || ${usageEvents.messageId} || '::' || coalesce(${usageEvents.requestId}, '') ELSE 'u:' || ${usageEvents.uuid} END) COLLATE "C"`
// Two sort columns, used only in DISTINCT ON, ORDER BY and PARTITION BY: the sort compares the
// bigint hash and reaches the ~60-char text only on a collision. All-time history 496 -> 459 ms in loadtest/.
const FOLD_KEY = sql`hashtextextended(coalesce(NULLIF(${usageEvents.messageId}, ''), ${usageEvents.uuid}), 0), ${FOLD_TEXT}`
// The first cast widens the whole addition to bigint. The ingest cap keeps new
// rows well inside int4, but rows stored under the older, looser cap can still
// overflow this sum — and it orders every DISTINCT ON, so one bad row would
// raise `integer out of range` on that user's every dashboard, history and guard
// query, permanently and with no way to delete it from the app.
const ROW_TOTAL = sql`(${usageEvents.inputTokens}::bigint + ${usageEvents.outputTokens} + ${usageEvents.cacheCreationTokens} + ${usageEvents.cacheReadTokens})`
// The whole fold order, the same in every query: a row the pool booked first (see foldEvents: a
// collector row must not displace it), then the largest total, then the earliest.
const FOLD_ORDER = sql`${FOLD_KEY}, (${usageEvents.uuid} LIKE ${`${POOL_UUID_PREFIX}%`}) DESC, ${ROW_TOTAL} DESC, ${usageEvents.ts} ASC`
// The group stamped at ingest, so a device moved since keeps its history where it was. NULL for a
// deleted group (deleteGroup moved its devices) and rows older than migration 0038's backfill.
const GROUP_ID = sql`COALESCE(${usageEvents.groupId}, d.group_id)`

/** The columns of `user_settings` anything actually reads. The rest of the table
 *  is dead weight kept only because dropping columns is one-way (see
 *  db/schema.ts), and a bare `select()` would ship all of it to the browser on
 *  every dashboard load — `settings` is returned wholesale by the settings route.
 *  `deviceLimit` is absent on purpose: device-limit.ts and the admin panel read it
 *  with their own narrow selects. */
const SETTINGS_COLS = {
	enforcedBlocking: userSettings.enforcedBlocking,
	poolEnabled: userSettings.poolEnabled,
	userId: userSettings.userId,
	weekResetHourUtc: userSettings.weekResetHourUtc,
	weekResetWeekday: userSettings.weekResetWeekday,
}

/** Lazily create and return the user's settings row. */
export async function ensureSettings(userId: string) {
	const existing = await db.select(SETTINGS_COLS).from(userSettings).where(eq(userSettings.userId, userId)).limit(1)
	if (existing[0]) {
		return existing[0]
	}
	const inserted = await db.insert(userSettings).values({ userId }).onConflictDoNothing().returning(SETTINGS_COLS)
	return (
		inserted[0] ??
		(await db.select(SETTINGS_COLS).from(userSettings).where(eq(userSettings.userId, userId)).limit(1))[0]
	)
}

/** The only writer of `usage_event`: a row that lands in a period already folded has to clear it.
 *  All rows are one user's. Returns the uuids stored, without the duplicates. */
export async function insertUsage(rows: (typeof usageEvents.$inferInsert)[]) {
	try {
		return await db
			.insert(usageEvents)
			.values(rows)
			.onConflictDoNothing({ target: [usageEvents.userId, usageEvents.uuid] })
			.returning({ uuid: usageEvents.uuid })
	} finally {
		// On an error too: a connection lost after the commit still stored them.
		const times = rows.map(r => r.ts.getTime())
		forgetClosedUsage(rows[0].userId, Math.min(...times), Math.max(...times))
	}
}

/** `run` over `items`, two at a time: a cold load must leave connections of the pool to others. */
async function inBatches<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
	const out: R[] = []
	for (let i = 0; i < items.length; i += 2) {
		out.push(...(await Promise.all(items.slice(i, i + 2).map(run))))
	}
	return out
}

/** Longest stretch one query folds: bounded, so an account's whole history never meets the
 *  statement timeout however long it gets. */
const FOLD_CHUNK_MS = 7 * DAY_MS

/** What {@link recentEvents} holds: the longest look-back of the jobs that read it, a closed week and a day. */
const RECENT_KEEP_MS = 8 * DAY_MS + 60 * 60 * 1000

/**
 * The user's folded messages since `since`, oldest first. Read from memory: the live dashboards ask
 * every five seconds and the guard before every prompt, and only the last {@link SETTLED_MS} can
 * have changed, so that is all a call reads from the database.
 */
async function recentEvents(userId: string, since: Date): Promise<FoldedRecord[]> {
	const held = closedUsage(userId)
	const now = Date.now()
	const keepFrom = Math.min(since.getTime(), now - RECENT_KEEP_MS)
	const recent =
		held.recent && held.recent.from <= keepFrom
			? held.recent
			: { byKey: new Map<string, FoldedRecord>(), from: keepFrom, to: keepFrom }
	const starts: number[] = []
	for (let t = recent.to; t < now; t += DAY_MS) {
		starts.push(t)
	}
	const slices = await inBatches(starts, t =>
		loadRecentEvents(userId, new Date(t), t + DAY_MS < now ? new Date(t + DAY_MS) : undefined),
	)
	// A caller with a shorter look-back trimmed the shared rows meanwhile.
	if (recent.from > keepFrom) {
		return recentEvents(userId, since)
	}
	for (const slice of slices) {
		foldInto(
			recent.byKey,
			slice.toSorted((a, b) => a.ts.getTime() - b.ts.getTime()),
		)
	}
	const events: FoldedRecord[] = []
	for (const [key, e] of recent.byKey) {
		const at = e.ts.getTime()
		if (at < keepFrom) {
			recent.byKey.delete(key)
		} else if (at >= since.getTime()) {
			events.push(e)
		}
	}
	recent.from = keepFrom
	recent.to = now - SETTLED_MS
	held.recent = recent
	return events
}

/**
 * Folded events for a user from `cutoff` up to `until`, joined to their device's group.
 *
 * The fold — collapse streamed segments to the largest row per logical message,
 * see fold.ts — runs IN SQL, the same DISTINCT ON as `loadDailyAggregates`.
 * Claude Code writes one row per streamed segment, so a fleet's raw row count is
 * an order of magnitude above its message count, and this is a per-request path
 * (the 5s dashboard poll, plus the collector guard on every prompt): folding in
 * Node meant shipping every segment over the wire to throw most of them away.
 * {@link recentEvents} folds the slices together, so a message cut by a bound is whole again.
 *
 * Per-message is as far as this can aggregate. The callers slice these rows by
 * several different windows (5h, weekly, one per model limit) and weigh them by
 * per-model cost, so they need the timestamp and model of each message.
 */
async function loadRecentEvents(userId: string, cutoff: Date, until?: Date): Promise<FoldedRecord[]> {
	const result = await db.execute(sql`
    SELECT DISTINCT ON (${FOLD_KEY})
      ${usageEvents.uuid} AS uuid,
      ${usageEvents.messageId} AS message_id,
      ${usageEvents.requestId} AS request_id,
      ${usageEvents.model} AS model,
      ${usageEvents.source} AS source,
      ${usageEvents.ts} AS ts,
      MIN(${usageEvents.ts}) OVER (PARTITION BY ${FOLD_KEY}) AS started_at,
      ${usageEvents.deviceId} AS device_id,
      ${GROUP_ID} AS group_id,
      ${usageEvents.claudeAccountId} AS claude_account_id,
      ${usageEvents.inputTokens} AS input_tokens,
      ${usageEvents.outputTokens} AS output_tokens,
      ${usageEvents.cacheCreationTokens} AS cache_creation_tokens,
      ${usageEvents.cacheCreation5mTokens} AS cache_creation_5m,
      ${usageEvents.cacheCreation1hTokens} AS cache_creation_1h,
      ${usageEvents.cacheReadTokens} AS cache_read_tokens
    FROM ${usageEvents}
    JOIN ${devices} d ON d.id = ${usageEvents.deviceId}
    WHERE ${usageEvents.userId} = ${userId}
      AND ${usageEvents.ts} >= ${cutoff.toISOString()}::timestamptz
      ${until ? sql`AND ${usageEvents.ts} < ${until.toISOString()}::timestamptz` : sql``}
    ORDER BY ${FOLD_ORDER}
  `)

	const rows = result as unknown as {
		uuid: string
		message_id: string | null
		request_id: string | null
		model: string | null
		source: string | null
		// Measured against postgres:17, not assumed: postgres-js on its own decodes
		// timestamptz to a Date, but through drizzle's `db.execute` the row comes back
		// undecoded, as wire text ('2026-06-18 12:00:00+00'). The union matches what
		// this file already does for the same kind of raw column (`last_ts` below) and
		// keeps `new Date()` correct if that ever changes — declaring it `Date` alone
		// typechecks and then throws at the first `e.ts.getTime()` in splitByShare,
		// i.e. on every dashboard load. int4 does arrive as a number, so it is not
		// wrapped.
		ts: string | Date
		started_at: string | Date
		device_id: string | null
		group_id: string | null
		claude_account_id: string | null
		input_tokens: number
		output_tokens: number
		cache_creation_tokens: number
		cache_creation_5m: number | null
		cache_creation_1h: number | null
		cache_read_tokens: number
	}[]
	// Null TTL breakdown → 0: pricing treats the untagged remainder (total minus
	// tagged) as 5m writes, so 0 means exactly "legacy row".
	return rows.map(r => ({
		cacheCreation1hTokens: r.cache_creation_1h ?? 0,
		cacheCreation5mTokens: r.cache_creation_5m ?? 0,
		cacheCreationTokens: r.cache_creation_tokens,
		cacheReadTokens: r.cache_read_tokens,
		claudeAccountId: r.claude_account_id,
		deviceId: r.device_id,
		groupId: r.group_id,
		inputTokens: r.input_tokens,
		messageId: r.message_id,
		model: r.model,
		outputTokens: r.output_tokens,
		requestId: r.request_id,
		source: r.source,
		startedAt: new Date(r.started_at),
		ts: new Date(r.ts),
		uuid: r.uuid,
	}))
}

/**
 * Folded, per-(UTC day × group × model) token aggregates — the cheap foundation
 * for the day / month / all-time usage figures.
 *
 * Folding (collapse streamed segments to the largest per logical message — see
 * fold.ts) is done IN SQL via DISTINCT ON so the whole table never has to be
 * pulled into Node: the result is one small row per active (day, group, model)
 * cell. Rows with no real tokens (e.g. "<synthetic>" placeholders) are dropped
 * by the HAVING clause. Days are bucketed in UTC to match the JS day keys
 * (`utcDay` in chart.ts), so a row and its chart bucket can never disagree.
 *
 * `from` and `until` are UTC midnights. The fold reads {@link FOLD_REACH_MS} past both, so a
 * message streamed over midnight counts once, on the day of its largest row.
 */
async function loadDailyAggregates(userId: string, from: Date, until?: Date): Promise<DailyAggRow[]> {
	const reach = (d: Date, ms: number) => new Date(d.getTime() + ms).toISOString()
	const result = await db.execute(sql`
    WITH folded AS (
      SELECT DISTINCT ON (${FOLD_KEY})
        (${usageEvents.ts} AT TIME ZONE 'UTC')::date AS day,
        ${usageEvents.deviceId} AS device_id,
        ${GROUP_ID} AS group_id,
        ${usageEvents.claudeAccountId} AS claude_account_id,
        ${usageEvents.model} AS model,
        ${usageEvents.source} AS source,
        ${usageEvents.inputTokens} AS input_tokens,
        ${usageEvents.outputTokens} AS output_tokens,
        ${usageEvents.cacheCreationTokens} AS cache_creation_tokens,
        ${usageEvents.cacheCreation5mTokens} AS cache_creation_5m,
        ${usageEvents.cacheCreation1hTokens} AS cache_creation_1h,
        ${usageEvents.cacheReadTokens} AS cache_read_tokens
      FROM ${usageEvents}
      JOIN ${devices} d ON d.id = ${usageEvents.deviceId}
      WHERE ${usageEvents.userId} = ${userId}
        AND ${usageEvents.ts} >= ${reach(from, -FOLD_REACH_MS)}::timestamptz
        ${until ? sql`AND ${usageEvents.ts} < ${reach(until, FOLD_REACH_MS)}::timestamptz` : sql``}
      ORDER BY ${FOLD_ORDER}
    )
    SELECT
      to_char(folded.day, 'YYYY-MM-DD') AS day,
      folded.group_id AS group_id,
      folded.model AS model,
      folded.source AS source,
      folded.device_id AS device_id,
      folded.claude_account_id AS claude_account_id,
      sum(folded.input_tokens)::bigint AS input,
      sum(folded.output_tokens)::bigint AS output,
      sum(folded.cache_creation_tokens)::bigint AS cache_creation,
      sum(coalesce(folded.cache_creation_5m, 0))::bigint AS cache_creation_5m,
      sum(coalesce(folded.cache_creation_1h, 0))::bigint AS cache_creation_1h,
      sum(folded.cache_read_tokens)::bigint AS cache_read
    FROM folded
    WHERE folded.day >= ${utcDay(from)}::date
      ${until ? sql`AND folded.day < ${utcDay(until)}::date` : sql``}
    -- By the date, not by position 1: that is the formatted text, and hashing a
    -- to_char() per message cost a fifth of the all-time scan in loadtest/.
    GROUP BY folded.day, 2, 3, 4, 5, 6
    HAVING (
      sum(folded.input_tokens) + sum(folded.output_tokens) +
      sum(folded.cache_creation_tokens) + sum(folded.cache_read_tokens)
    ) > 0
  `)

	const rows = result as unknown as {
		day: string
		group_id: string | null
		model: string | null
		source: string | null
		device_id: string | null
		claude_account_id: string | null
		input: string
		output: string
		cache_creation: string
		cache_creation_5m: string
		cache_creation_1h: string
		cache_read: string
	}[]
	return rows.map(r => ({
		cacheCreation1hTokens: Number(r.cache_creation_1h),
		cacheCreation5mTokens: Number(r.cache_creation_5m),
		cacheCreationTokens: Number(r.cache_creation),
		cacheReadTokens: Number(r.cache_read),
		claudeAccountId: r.claude_account_id,
		day: r.day,
		deviceId: r.device_id,
		groupId: r.group_id,
		inputTokens: Number(r.input),
		model: r.model,
		outputTokens: Number(r.output),
		source: r.source,
	}))
}

/** Daily aggregates from the UTC day `since`, or from the first event. A closed day is folded once
 *  and held ({@link closedUsage}); today and yesterday are read again on every call. */
async function dailyRows(userId: string, since?: Date): Promise<DailyAggRow[]> {
	const held = closedUsage(userId)
	const now = Date.now()
	const first = since ?? (await firstEventDay(userId))
	if (!first) {
		return []
	}
	// Runs of days nobody folded yet, none longer than a chunk.
	const runs: { from: number; until: number }[] = []
	let day = first.getTime()
	for (; isClosed(day + DAY_MS, now); day += DAY_MS) {
		if (held.days.has(utcDay(new Date(day)))) {
			continue
		}
		const run = runs.at(-1)
		if (run?.until === day && day - run.from < FOLD_CHUNK_MS) {
			run.until += DAY_MS
		} else {
			runs.push({ from: day, until: day + DAY_MS })
		}
	}
	const [open] = await Promise.all([
		loadDailyAggregates(userId, new Date(day)),
		inBatches(runs, async ({ from, until }) => {
			const byDay = Map.groupBy(await loadDailyAggregates(userId, new Date(from), new Date(until)), r => r.day)
			for (let d = from; d < until; d += DAY_MS) {
				const key = utcDay(new Date(d))
				held.days.set(key, byDay.get(key) ?? [])
			}
		}),
	])
	const rows: DailyAggRow[] = []
	for (let d = first.getTime(); d < day; d += DAY_MS) {
		rows.push(...(held.days.get(utcDay(new Date(d))) ?? []))
	}
	return [...rows, ...open]
}

async function firstEventDay(userId: string) {
	const [first] = await db
		.select({ ts: usageEvents.ts })
		.from(usageEvents)
		.where(eq(usageEvents.userId, userId))
		.orderBy(asc(usageEvents.ts))
		.limit(1)
	return first && new Date(`${utcDay(first.ts)}T00:00:00.000Z`)
}

export interface LiveGroupUsage {
	groupId: string | null
	name: string
	color: string
	/** Claims no slice: its budget percentages are of the whole account. */
	watchOnly: boolean
	/** Percent of the account limit this group is budgeted; null when it holds no
	 *  slice here (watch-only, ungrouped, or moved to another account). */
	slicePct: number | null
	/** slicePct minus this group's part of what watch-only groups spent in the window;
	 *  null when it holds no slice. */
	sessionSliceLeftPct: number | null
	weeklySliceLeftPct: number | null
	/** Usage measured against the group's budget slice (its slice_pct of the
	 *  account limit) — the "am I eating the other group's half?" view. */
	sessionBudgetPct: number
	weeklyBudgetPct: number
	/** The same budget-slice scale, split by cost share alone — the answer delta
	 *  attribution would give with no recorded change points. */
	sessionCostPct: number
	weeklyCostPct: number
	/** Points of the account percentage this group accounts for, unrounded; the
	 *  groups on an account sum to its headline figure. */
	sessionAccountPct: number
	weeklyAccountPct: number
	/** Live devices in the group signed into this account. */
	/** Live devices in the group signed into this account; lastUsedAt is its latest
	 *  event on this account in the loaded window, lastSeenAt any collector call. */
	devices: { id: string; name: string; lastSeenAt: string | null; lastUsedAt: string | null }[]
	/** Latest event this group metered on this account; says when a group that
	 *  switched away was last here. */
	lastUsedAt: string | null
	sessionTokens: number
	weeklyTokens: number
	/** List-price dollars the group spent in the window, and its cap there (null: no cap). */
	sessionCostUsd: number
	weeklyCostUsd: number
	sessionCostLimitUsd: number | null
	weeklyCostLimitUsd: number | null
	/** All-bucket totals (incl. cache_read) — comparable with ccusage's Total. */
	sessionTotalTokens: number
	weeklyTotalTokens: number
	/** Which models the group used (and precise token counts) over the 5h
	 *  session window. */
	sessionModels: ModelUsage[]
	/** Which models the group used over the weekly window — the broader, more
	 *  stable view than the 5h session. */
	models: ModelUsage[]
}

/** Token totals + USD cost (at public API list prices) for one spend period. */
export interface SpendPeriod {
	totals: TokenTotals
	costUsd: number
}

/** Money spent over the current weekly window and the current UTC calendar
 *  month. Cost is accrued per model (rates differ), then summed. */
export interface Spend {
	week: SpendPeriod
	month: SpendPeriod
}

const emptySpend = (): Spend => ({
	month: { costUsd: 0, totals: { ...EMPTY_TOTALS } },
	week: { costUsd: 0, totals: { ...EMPTY_TOTALS } },
})

/** One group's slice of a per-model official limit. */
export interface LiveModelLimitGroup {
	groupId: string | null
	name: string
	color: string
	watchOnly: boolean
	/** Against the group's budget slice, like sessionBudgetPct. */
	budgetPct: number
	/** Points of the model limit itself, like weeklyAccountPct. */
	accountPct: number
	/** Billable tokens of this model family in the limit's window. */
	tokens: number
}

/** A per-model official limit (e.g. the Fable weekly cap) with the same
 *  local-token-share group split as the session/weekly limits. */
export interface LiveModelLimit {
	/** Model family key from the rate-limit header ("fable", "opus"). */
	model: string
	/** Friendly label ("Fable"). */
	label: string
	/** Window key from the header ("5h", "7d"). */
	window: string
	/** Claude's official utilization for this model limit. */
	pct: number
	/** Percentage points this family contributes to the account-wide Weekly. */
	weeklyContributionPct: number
	/** The same Weekly percentage split by cost share alone. */
	weeklyCostPct: number
	resetsAt: Date | null
	groups: LiveModelLimitGroup[]
}

export interface LiveDashboard {
	/** The Anthropic account these figures belong to. Null only before any
	 *  collector has reported a login, i.e. the setup state. */
	accountId: string | null
	/** Email of the Claude login, falling back to the org name. Null for the
	 *  bucket holding devices whose login we can't identify. */
	accountLabel: string | null
	/** True once the collector has reported real utilization at least once. */
	connected: boolean
	source: 'sub' | 'api' | null
	reportedAt: Date | null
	fiveHourPct: number
	/** False for plans without a 5h window (Ultra): fiveHourPct then reads 0 and means nothing. */
	hasFiveHour: boolean
	sevenDayPct: number
	fiveHourResetsAt: Date | null
	sevenDayResetsAt: Date | null
	sessionProjection: SessionProjection | null
	/** Account-wide readings inside the current 5h and weekly windows, oldest first, for the window chart. */
	fiveHourPoints: { at: Date; pct: number }[]
	sevenDayPoints: { at: Date; pct: number }[]
	groups: LiveGroupUsage[]
	/** Per-model official limits (e.g. Fable weekly), group-split like above. */
	modelLimits: LiveModelLimit[]
	/** Money spent this week (weekly window) and this calendar month. */
	spend: Spend
	/** Anthropic's split of the current week by surface; empty when no collector sent it. */
	weeklySurfaces: WeeklySurface[]
}

type WeeklySurface = NonNullable<ClaudeAccountRow['weeklySurfaces']>[number]

const HOUR_MS = 60 * 60 * 1000
const FIVE_H_MS = 5 * HOUR_MS
const SEVEN_D_MS = 7 * 24 * HOUR_MS

/** Duration of a rate-limit window key ("5h", "7d", …); null outside the supported range.
 *  Months are approximated as 30 days — only the split window, not limit math. */
export function windowDurationMs(window: string): number | null {
	const m = window.match(/^(\d+)([hdwm])$/)
	if (!m) {
		return null
	}
	const n = Number(m[1])
	// "0h" has no length: a window start divides by it. Rows stored before ingest refused it still carry it.
	if (n === 0) {
		return null
	}
	const unit =
		m[2] === 'h' ? HOUR_MS : m[2] === 'd' ? 24 * HOUR_MS : m[2] === 'w' ? 7 * 24 * HOUR_MS : 30 * 24 * HOUR_MS
	// A stored model window also decides how far back every dashboard scans and how long points live.
	return n * unit <= 31 * 24 * HOUR_MS ? n * unit : null
}

/** Scale an account-share pct to a per-group budget pct against the group's
 *  slice (the fraction of the account limit it is budgeted, 1 = whole), so with
 *  a half slice a group at 50% of the account reads 100%.
 *  Uncapped: past 100% the group has overrun its slice and is eating another
 *  group's, which is worth seeing. Takes the *unrounded* share so the scaling
 *  doesn't amplify a rounding error (at a 1/10 slice 0.5pt would become 5pt).
 *  Rounds to a tenth of a point, the precision the UI shows.
 *  `watchPct` is what watch-only groups spent in the same window: it comes off the
 *  top, so the slice is of the (100 - watchPct)% they left. */
export function groupBudgetPct(share: { exactPct: number } | undefined, slice: number, watchPct = 0) {
	// Floor at 1% left: watch groups that ate the whole account would otherwise divide by zero.
	const left = Math.max(0.01, 1 - watchPct / 100)
	return roundTenth((share?.exactPct ?? 0) / (slice * left))
}

const modelsCost = (models: ModelUsage[]) => models.reduce((sum, m) => sum + m.costUsd, 0)

/** The part of the account limit a slice really has once watch-only groups took `watchPct` off the top. */
export function sliceLeftPct(slice: number, watchPct: number) {
	return roundTenth(slice * Math.max(0, 100 - watchPct))
}

/** The groups that claim a slice of an account (those with a live device on it),
 *  each with its slice as a fraction of the account: its own slice_pct, so the
 *  slices may add up to less or more than the whole. A watch-only group claims
 *  none, and a group whose devices all moved to another account stops claiming
 *  one here while its usage stays. */
export function slottedGroups(
	accountDevices: { revoked: boolean; groupId: string | null }[],
	groupRows: { id: string; watchOnly: boolean; slicePct: number }[],
): Map<string, number> {
	const slices = new Map<string, number>()
	for (const d of accountDevices) {
		const g = groupRows.find(g => g.id === d.groupId)
		if (!d.revoked && g && !g.watchOnly) {
			slices.set(g.id, g.slicePct / 100)
		}
	}
	return slices
}

/** A recorded reading of the official percentage at an instant. The rise
 *  between two readings is what delta attribution splits. */
export interface PctPoint {
	at: Date
	pct: number
}

/** Grid a limit sample's window start is snapped to — see recordLimitSample. */
const SAMPLE_GRID_MS = 5 * 60 * 1000

// One account-wide ceiling across all models so changing the model name cannot
// mint a new budget. A collector polls 1,440 times a day and most polls repeat.
const DAILY_POINTS = 4096
// Bound reads too, including rows written before ingest had ceilings. Newest
// first to keep the current window, then restore chronological order for the split.
const MAX_POINTS = 65_536
const MAX_SAMPLES = 256

/** Start of the window of length `len` that contains `now`, given the reset the
 *  collector reported. A reset already in the past opened the current window, so
 *  it steps forward by whole windows instead of falling back to `now - len` —
 *  between a reset and the next report (five minutes by default) that is the
 *  difference between counting this window and counting the one that just ended.
 *
 *  A stored reset further ahead than one whole window would put the
 *  start in the future, leaving the window empty and the entire account pct
 *  with no group to split it over. Rolling window for that, and for no reading at all. */
export function windowStartOf(resetsAt: Date | null, now: Date, len: number): Date {
	if (!resetsAt || resetsAt.getTime() > now.getTime() + len) {
		return new Date(now.getTime() - len)
	}
	const periods = Math.floor((now.getTime() - resetsAt.getTime()) / len)
	return new Date(resetsAt.getTime() + periods * len)
}

/** Whether a percentage reported against `resetsAt` still describes the window
 *  `now` falls in. Anthropic zeroes utilization at the reset, but the collector
 *  only reports every few minutes, so between the two the stored pct belongs to
 *  a window that no longer exists. Per window, never per report: the 5h and the
 *  weekly reset at different times of day, so one can be expired while the other
 *  is still the freshest thing we have. */
export function windowExpired(resetsAt: Date | null, now: Date): boolean {
	return resetsAt !== null && resetsAt.getTime() <= now.getTime()
}

/** Whether a reading opens a new change point, given the last one stored for the
 *  same window (undefined when it is the window's first).
 *
 *  Rises are recorded, and falls only when deep enough to be an early reset
 *  ({@link EARLY_RESET_DROP_PCT}). A shallow fall means two devices on this
 *  account read the endpoint moments apart and their posts landed out of order
 *  (the timestamp is receipt time). Storing that dip would make the recovery back
 *  to the true value read as an extra rise, inflating the denominator and
 *  diluting every real group. An early reset needs its row, or no later reading
 *  would rise past the old peak and the window's new usage would go unattributed.
 *  A reset on schedule needs none: the caller scopes `prev` to the current window
 *  and riseWeights anchors each window at 0. The tolerance covers `real`-column float32
 *  round-tripping; readings carry one decimal.
 *
 *  Within the storage budget, readings too close together to attribute separately
 *  are merged at read time ({@link MERGE_INTERVAL_MS}) rather than dropped
 *  here, so a later, better-calibrated read can still use them — and so the
 *  series stays the account's full-resolution record of what Anthropic said.
 *  Duplicate posts cost nothing: repeated devices report the same pct, which
 *  is not a rise. */
export function shouldRecordPoint(prev: { pct: number } | undefined, pct: number): boolean {
	return !prev || pct - prev.pct >= 0.05 || prev.pct - pct >= EARLY_RESET_DROP_PCT
}

/**
 * Weight per share key from recorded rises of the official percentage: each
 * rise between two readings is split by the cost of the events inside that
 * interval, so a percentage point is charged to whoever was active when it was
 * actually burned instead of being smeared over the whole window by cost. A
 * rise over an interval with no priceable events stays unattributed: it was
 * burned outside the fleet (claude.ai, another machine), not by the groups.
 * Weights are pct points, scaled down only when corrections leave the official
 * pct below the sum of rises.
 *
 * The window opens at 0% by definition, which anchors the first rise; a final
 * synthetic reading at (`now`, `targetPct`) carries any rise the account row
 * already shows but no change point recorded yet — which also makes the
 * no-points case degrade to exactly the whole-window cost split.
 *
 * `lagMs` shifts every event forward by how long this account's own history
 * says its tokens take to reach Anthropic's meter, so a rise is matched with
 * the work that caused it rather than with whatever was running when it
 * surfaced.
 *
 * Returns null when the window has no readings and no rise has events behind
 * it; callers then fall back to the plain cost split.
 */
function riseWeights(
	timeline: { ts: number; key: string | null; cost: number }[],
	points: PctPoint[],
	windowStart: Date,
	now: Date,
	targetPct: number,
	lagMs: number,
): Map<string | null, number> | null {
	const nowMs = now.getTime()
	// After an early reset the official pct counts from 0 again, so the window
	// effectively reopens at the last reading before the drop.
	const live = sinceEarlyReset(
		points
			.filter(p => p.at.getTime() > windowStart.getTime() && p.at.getTime() <= nowMs)
			.toSorted((a, b) => a.at.getTime() - b.at.getTime()),
	)
	const startMs = live.from?.getTime() ?? windowStart.getTime()
	let last = { at: startMs, pct: 0 }
	const bounds = [last]
	// A merged-away reading's rise carries forward to the next kept reading (or to
	// the synthetic final one below).
	const kept = mergePoints(live.points, startMs)
	for (const p of kept) {
		last = { at: p.at.getTime(), pct: p.pct }
		bounds.push(last)
	}
	if (targetPct > last.pct) {
		// The tail rise the account row already shows but no reading recorded yet.
		// Inside the merge interval it extends the last interval rather than opening
		// the hairline one the merging above exists to prevent — safe to move the
		// bound here because this happens once, so it cannot chain.
		if (bounds.length > 1 && nowMs - last.at < MERGE_INTERVAL_MS) {
			last.at = nowMs
			last.pct = targetPct
		} else {
			bounds.push({ at: nowMs, pct: targetPct })
		}
	}
	// Anchored at its start, a message that straddled the reset belongs to the
	// window it started in; the window filter upstream only sees its end.
	const events = timeline.filter(e => e.ts >= startMs).toSorted((a, b) => a.ts - b.ts)
	const weights = new Map<string | null, number>()
	let totalRise = 0
	let i = 0
	for (let b = 1; b < bounds.length; b++) {
		const end = bounds[b].at
		const rise = bounds[b].pct - bounds[b - 1].pct
		// Events are consumed even when the rise is <= 0 (a downward correction):
		// they explain no rise and must not leak into the next interval.
		// `lagMs` cuts both ends of the timeline and both are meant: work from before
		// the reset counted against the previous window no matter when the meter
		// caught up, and work inside the last `lagMs` has not reached the meter yet,
		// so no recorded rise can be its. Both still count in the cost-share fallback
		// and in the token totals.
		const from = i
		while (i < events.length && events[i].ts + lagMs <= end) {
			i += 1
		}
		if (rise <= 0) {
			continue
		}
		totalRise += rise
		let costSum = 0
		for (let e = from; e < i; e++) {
			costSum += events[e].cost
		}
		if (costSum === 0) {
			continue
		}
		for (let e = from; e < i; e++) {
			const { cost, key } = events[e]
			weights.set(key, (weights.get(key) ?? 0) + rise * (cost / costSum))
		}
	}
	if (weights.size === 0 && kept.length === 0) {
		return null
	}
	const scale = totalRise > targetPct ? targetPct / totalRise : 1
	for (const [key, w] of weights) {
		weights.set(key, w * scale)
	}
	return weights
}

interface ShareEntry {
	/** This key's share of the official pct, unrounded — scaled to a budget pct
	 *  before display, so rounding happens once, at the end. */
	exactPct: number
	/** The same share by cost weighting alone — what exactPct degrades to without
	 *  change points. Shown beside it as a second opinion when the two disagree. */
	costPct: number
	tokens: number
	/** All-bucket total (incl. cache_read); display only, never used for splits. */
	totalTokens: number
	models: ModelUsage[]
}

/** Split an official account-wide percentage across groups by default, or a
 *  caller-supplied event key. With recorded {@link PctPoint}s, each rise is
 *  attributed to the keys active in its interval ({@link riseWeights}) and a
 *  rise nobody here explains is left out, so the keys may sum below the official
 *  pct. Without readings the whole percentage is split by each key's share of estimated cost
 *  (API list prices) within the window — weighting buckets (output 5×, cache
 *  write 1.25×, cache read 0.1×) and models (Fable > Opus > Sonnet > Haiku)
 *  like Anthropic's cost-based limit accounting. Token fields stay
 *  billable/total for display.
 *
 *  `calibration` replaces those list prices with what this account's own rises
 *  say Anthropic actually charges, and shifts events by its measured meter lag.
 *  Absent (or never fitted well enough to keep) the list prices stand. */
export function splitByShare(
	events: FoldedRecord[],
	windowStart: Date,
	now: Date,
	officialPct: number,
	points?: PctPoint[],
	calibration?: Calibration | null,
	keyOf?: (event: FoldedRecord) => string | null,
): Map<string | null, ShareEntry> {
	const byKey = new Map<string | null, FoldedRecord[]>()
	for (const e of filterByWindow(events, windowStart, now)) {
		const k = keyOf ? keyOf(e) : (e.groupId ?? null)
		const arr = byKey.get(k)
		if (arr) {
			arr.push(e)
		} else {
			byKey.set(k, [e])
		}
	}
	const tokensByKey = new Map<string | null, number>()
	const totalByKey = new Map<string | null, number>()
	const costByKey = new Map<string | null, number>()
	const modelsByKey = new Map<string | null, ModelUsage[]>()
	// Per-message cost at its anchored instant, across all keys — what riseWeights
	// slices into attribution intervals.
	const timeline: { ts: number; key: string | null; cost: number }[] = []
	let totalCost = 0
	for (const [k, folded] of byKey) {
		const totals = sumTokens(folded)
		tokensByKey.set(k, billableTokens(totals))
		totalByKey.set(k, totals.totalTokens)
		let cost = 0
		for (const e of folded) {
			const c = calibration ? weightedCost(costBuckets(e, e.model), calibration.weights) : costUsd(e)
			cost += c
			timeline.push({ cost: c, key: k, ts: anchorTs(e, calibration?.anchor) })
		}
		costByKey.set(k, cost)
		modelsByKey.set(k, modelBreakdown(folded))
		totalCost += cost
	}
	const target = Math.max(0, officialPct)
	const rise = points ? riseWeights(timeline, points, windowStart, now, target, calibration?.lagMs ?? 0) : null
	const costShareOf = (k: string | null) => (totalCost > 0 ? target * ((costByKey.get(k) ?? 0) / totalCost) : 0)
	const shareOf = (k: string | null) => (rise ? (rise.get(k) ?? 0) : costShareOf(k))

	const out = new Map<string | null, ShareEntry>()
	for (const [k, tok] of tokensByKey) {
		out.set(k, {
			costPct: costShareOf(k),
			exactPct: shareOf(k),
			models: modelsByKey.get(k) ?? [],
			tokens: tok,
			totalTokens: totalByKey.get(k) ?? 0,
		})
	}
	return out
}

/** One Anthropic account's slice of a user's fleet: the account row plus the
 *  rule for which of the user's devices count against it. */
export interface AccountView {
	/** Null only for a user no collector has reported for yet. */
	account: ClaudeAccountRow | null
	userId: string
	/** A device is stamped with an account on its first limits post. Rows from
	 *  never-stamped devices (API-key logins, fresh installs, collectors older
	 *  than multi-account) fold into the unidentified bucket — or into the only
	 *  account there is, so a single-account fleet always adds up. */
	absorbsUnstamped: boolean
}

/** Does a device (or an event, by the account stamped on it) belong to this
 *  account's view? */
export function inAccount(
	view: { account: { id: string } | null; absorbsUnstamped: boolean },
	accountId: string | null,
): boolean {
	return accountId === (view.account?.id ?? null) || (accountId === null && view.absorbsUnstamped)
}

/** Does a device hold a slot on this account's view, through any account it is on? */
export function deviceInAccount(
	view: { account: { id: string } | null; absorbsUnstamped: boolean },
	device: { accountIds: (string | null)[] },
): boolean {
	return device.accountIds.some(id => inAccount(view, id))
}

/** How far a device's account reports may trail its newest one and still count as
 *  the same round. Each limits tick posts every login within seconds; a login the
 *  machine stopped reporting (logged out, token expired) drops after this. */
const DEVICE_ACCOUNT_ROUND_MS = 15 * 60_000

/**
 * Each device with the accounts it is on: the one it is bound to plus every account
 * it reported in its latest round, so a machine running pi on a second subscription
 * holds its group's slot on both. A collector that stopped keeps its last round.
 */
export function withAccountIds<D extends { id: string; claudeAccountId: string | null }>(
	deviceRows: D[],
	seen: { claudeAccountId: string; deviceId: string; seenAt: Date }[],
): (D & { accountIds: (string | null)[] })[] {
	const newest = new Map<string, number>()
	for (const s of seen) {
		newest.set(s.deviceId, Math.max(newest.get(s.deviceId) ?? 0, s.seenAt.getTime()))
	}
	return deviceRows.map(d => {
		const accountIds = new Set([d.claudeAccountId])
		for (const s of seen) {
			if (s.deviceId === d.id && s.seenAt.getTime() >= (newest.get(d.id) ?? 0) - DEVICE_ACCOUNT_ROUND_MS) {
				accountIds.add(s.claudeAccountId)
			}
		}
		return { ...d, accountIds: [...accountIds] }
	})
}

/** The user's devices with {@link withAccountIds}, for every split that decides slots. */
export async function loadDevicesWithAccounts(userId: string) {
	const [rows, seen] = await Promise.all([
		db
			.select({
				claudeAccountId: devices.claudeAccountId,
				groupId: devices.groupId,
				id: devices.id,
				lastSeenAt: devices.lastSeenAt,
				name: devices.name,
				revoked: devices.revoked,
			})
			.from(devices)
			.where(eq(devices.userId, userId)),
		db
			.select({
				claudeAccountId: deviceAccounts.claudeAccountId,
				deviceId: deviceAccounts.deviceId,
				seenAt: deviceAccounts.seenAt,
			})
			.from(deviceAccounts)
			.innerJoin(devices, eq(devices.id, deviceAccounts.deviceId))
			.where(eq(devices.userId, userId)),
	])
	return withAccountIds(rows, seen)
}

/**
 * Every Anthropic account this user's fleet reports on. Always at least one
 * entry: a user whose collectors have never reported gets a placeholder view so
 * the dashboard still renders its setup state.
 *
 * The unidentified bucket sorts first, which makes `[0]` the account that
 * absorbs unstamped devices — the guard relies on that.
 *
 * An account gets a view while a live device is on it, or while its week is
 * still running: a machine that switched away left that week's usage (and its
 * groups' share of it) on the old account. The unidentified bucket only counts
 * while unstamped devices remain, since everything in it moves on identifying.
 */
export async function listAccountViews(userId: string): Promise<AccountView[]> {
	return (await loadAccountViews(userId)).views
}

// Reuse the same device snapshot for account visibility and group slots.
async function loadAccountViews(userId: string) {
	const [rows, deviceRows] = await Promise.all([
		db
			.select()
			.from(claudeAccounts)
			.where(and(eq(claudeAccounts.userId, userId), visibleAccount())),
		loadDevicesWithAccounts(userId),
	])
	const liveOn = new Set(deviceRows.filter(d => !d.revoked).flatMap(d => d.accountIds))
	const views = accountViews(
		// The bucket also answers for devices that never reported a login.
		rows.filter(
			a =>
				liveOn.has(a.id) ||
				(a.extId === null
					? liveOn.has(null)
					: a.hiddenAt === null && a.sevenDayResetsAt !== null && a.sevenDayResetsAt > new Date()),
		),
		userId,
	)
	return { views, deviceRows }
}

/** {@link listAccountViews} minus the query. */
export function accountViews(rows: ClaudeAccountRow[], userId: string): AccountView[] {
	if (rows.length === 0) {
		return [{ absorbsUnstamped: true, account: null, userId }]
	}
	const sorted = rows.toSorted((a, b) => {
		if ((a.extId === null) !== (b.extId === null)) {
			return a.extId === null ? -1 : 1
		}
		return a.createdAt.getTime() - b.createdAt.getTime()
	})
	const only = sorted.length === 1
	return sorted.map(account => ({ absorbsUnstamped: only || account.extId === null, account, userId }))
}

/**
 * Real utilization of ONE Anthropic account as last reported by a collector
 * (which reads it from the local Claude Code login), with a local token-share
 * split per group. `connected: false` until a collector has reported once.
 */
async function loadLiveDashboard(
	view: AccountView,
	now: Date,
	shared: () => ReturnType<typeof loadSharedRows>,
): Promise<LiveDashboard> {
	const acct = view.account
	const hasLimits = acct != null && (acct.fiveHourPct !== null || acct.sevenDayPct !== null)

	const clampPct = (v: number | null | undefined) => Math.min(100, Math.max(0, v ?? 0))
	// A reading whose window has reset describes a window that is over, whatever
	// its age: report it as the zero Anthropic already moved to rather than
	// showing (and blocking prompts on) last window's number for another few
	// minutes. The two windows reset at different times, so they expire apart.
	const livePct = (v: number | null | undefined, resetsAt: Date | null) =>
		windowExpired(resetsAt, now) ? 0 : clampPct(v)
	const fiveHourResetsAt = acct?.fiveHourResetsAt ? new Date(acct.fiveHourResetsAt) : null
	const sevenDayResetsAt = acct?.sevenDayResetsAt ? new Date(acct.sevenDayResetsAt) : null
	const base = {
		accountId: acct?.id ?? null,
		accountLabel: acct ? accountLabel(acct) : null,
		fiveHourPct: livePct(acct?.fiveHourPct, fiveHourResetsAt),
		fiveHourResetsAt,
		hasFiveHour: acct?.fiveHourPct != null,
		reportedAt: acct?.limitsReportedAt ? new Date(acct.limitsReportedAt) : null,
		sevenDayPct: livePct(acct?.sevenDayPct, sevenDayResetsAt),
		sevenDayResetsAt,
		source: (acct?.limitSource as 'sub' | 'api' | null) ?? null,
		weeklySurfaces: windowExpired(sevenDayResetsAt, now) ? [] : (acct?.weeklySurfaces ?? []),
	}

	if (!hasLimits) {
		return {
			connected: false,
			fiveHourPoints: [],
			groups: [],
			modelLimits: [],
			sessionProjection: null,
			sevenDayPoints: [],
			spend: emptySpend(),
			...base,
		}
	}

	const { fiveStart, weekStart, modelWindows, earliestStart: pointsFrom } = limitWindows(acct, now)

	// The shared flight loads a superset window (see getLiveDashboards); every
	// consumer below filters to its exact window, so the wider bound only costs
	// scan range, never correctness. The change points ride alongside: they are
	// per account, so they can't live in the shared flight.
	const [[allEvents, groupRows, allAggRows, deviceRows], pointRows] = await Promise.all([
		shared(),
		db
			.select({
				at: limitChangePoints.at,
				model: limitChangePoints.model,
				pct: limitChangePoints.pct,
				window: limitChangePoints.window,
			})
			.from(limitChangePoints)
			.where(and(eq(limitChangePoints.claudeAccountId, acct.id), gte(limitChangePoints.at, pointsFrom)))
			.orderBy(desc(limitChangePoints.at))
			.limit(MAX_POINTS)
			.then(rows => rows.toReversed()),
	])
	// The model filter is not optional: one table holds both series, so dropping it
	// would feed a model family's rises into the account headline and back.
	const pointsFor = (w: PointWindow, model = '') => pointRows.filter(p => p.window === w && p.model === model)
	const chartPoints = (w: PointWindow, start: Date) =>
		pointsFor(w)
			.filter(p => p.at >= start)
			.map(p => ({ at: p.at, pct: p.pct }))

	// The devices signed into this account now: they decide which groups hold a slice here.
	const myDevices = deviceRows.filter(d => deviceInAccount(view, d))
	// Usage goes by the account stamped on each event, not the device's current
	// one: a machine that switched Claude accounts leaves its history behind.
	const events = accountKeys(view).flatMap(key => allEvents.get(key) ?? [])
	const aggRows = accountKeys(view).flatMap(key => allAggRows.get(key) ?? [])

	// Every group with a LIVE device on this account claims its slice_pct of
	// that account's limit: a group that never touches this subscription can't
	// spend its budget, and a group whose only device was revoked stops claiming
	// one (its historical events still count in the split above). "Ungrouped" and
	// watch-only rows claim no slice and read against the whole account instead.
	const watchOnly = new Set(groupRows.filter(g => g.watchOnly).map(g => g.id))
	const slotted = slottedGroups(myDevices, groupRows)
	const calibration = acct?.calibration ?? null
	const sessionSplit = splitByShare(events, fiveStart, now, base.fiveHourPct, pointsFor('5h'), calibration)
	const weeklySplit = splitByShare(events, weekStart, now, base.sevenDayPct, pointsFor('7d'), calibration)

	// Keep idle groups visible after a reset, and retain usage without a named group.
	const keys = new Set([...sessionSplit.keys(), ...weeklySplit.keys(), ...groupRows.map(g => g.id)])
	const isWatchOnly = (id: string | null) => id !== null && watchOnly.has(id)
	const labelFor = (id: string | null) => {
		const g = id === null ? undefined : groupRows.find(g => g.id === id)
		return {
			color: g?.color ?? '#94a3b8',
			name: id === null ? 'Ungrouped' : (g?.name ?? 'Unknown'),
			watchOnly: isWatchOnly(id),
		}
	}
	const sliceOf = (id: string | null) => (id === null ? undefined : slotted.get(id))
	const costLimitsOf = (id: string | null) => {
		const g = groupRows.find(g => g.id === id)
		return {
			sessionCostLimitUsd: g?.sessionCostLimitUsd ?? null,
			weeklyCostLimitUsd: g?.weeklyCostLimitUsd ?? null,
		}
	}
	const exactPctOf = (s: ShareEntry) => s.exactPct
	const slicePctOf = (id: string | null) => {
		const slice = sliceOf(id)
		return slice === undefined ? null : slice * 100
	}
	const watchPctIn = (split: Map<string | null, ShareEntry>, pctOf: (s: ShareEntry) => number) => {
		let watchPct = 0
		for (const [key, s] of split) {
			if (isWatchOnly(key)) {
				watchPct += pctOf(s)
			}
		}
		return watchPct
	}
	const sliceLeftPctFor = (id: string | null, split: Map<string | null, ShareEntry>) => {
		const slice = sliceOf(id)
		return slice === undefined ? null : sliceLeftPct(slice, watchPctIn(split, exactPctOf))
	}
	// A group holds a slice only while a live device of it is on this account; one
	// that switched away (or watches) reads its plain share. Slotted groups split
	// what the watch-only groups left in the same window.
	const budgetPctFor = (
		id: string | null,
		split: Map<string | null, ShareEntry>,
		pctOf: (s: ShareEntry) => number,
	) => {
		const share = split.get(id)
		const exactPct = share === undefined ? 0 : pctOf(share)
		const slice = sliceOf(id)
		if (slice === undefined) {
			return groupBudgetPct({ exactPct }, 1)
		}
		return groupBudgetPct({ exactPct }, slice, watchPctIn(split, pctOf))
	}
	const costPctOf = (s: ShareEntry) => s.costPct

	const lastUsedAt = latestUse(events, e => e.groupId ?? null)
	const deviceLastUsedAt = latestUse(events, e => e.deviceId ?? null)
	const groupUsages: LiveGroupUsage[] = [...keys].map(id => ({
		groupId: id,
		...labelFor(id),
		slicePct: slicePctOf(id),
		sessionSliceLeftPct: sliceLeftPctFor(id, sessionSplit),
		weeklySliceLeftPct: sliceLeftPctFor(id, weeklySplit),
		sessionBudgetPct: budgetPctFor(id, sessionSplit, exactPctOf),
		weeklyBudgetPct: budgetPctFor(id, weeklySplit, exactPctOf),
		sessionCostPct: budgetPctFor(id, sessionSplit, costPctOf),
		weeklyCostPct: budgetPctFor(id, weeklySplit, costPctOf),
		sessionAccountPct: sessionSplit.get(id)?.exactPct ?? 0,
		weeklyAccountPct: weeklySplit.get(id)?.exactPct ?? 0,
		lastUsedAt: lastUsedAt(id),
		devices: myDevices
			.filter(d => !d.revoked && d.groupId === id)
			.map(d => ({
				id: d.id,
				lastSeenAt: d.lastSeenAt?.toISOString() ?? null,
				lastUsedAt: deviceLastUsedAt(d.id),
				name: d.name,
			})),
		sessionTokens: sessionSplit.get(id)?.tokens ?? 0,
		weeklyTokens: weeklySplit.get(id)?.tokens ?? 0,
		sessionCostUsd: modelsCost(sessionSplit.get(id)?.models ?? []),
		weeklyCostUsd: modelsCost(weeklySplit.get(id)?.models ?? []),
		...costLimitsOf(id),
		sessionTotalTokens: sessionSplit.get(id)?.totalTokens ?? 0,
		weeklyTotalTokens: weeklySplit.get(id)?.totalTokens ?? 0,
		// Model breakdowns per window (each matches that window's token figure).
		sessionModels: sessionSplit.get(id)?.models ?? [],
		models: weeklySplit.get(id)?.models ?? [],
	}))
	groupUsages.sort((a, b) => b.weeklyTokens - a.weeklyTokens)

	// Per-model official limits: split each model cap across groups over the
	// limit's own window, on that family's own change points — the same delta
	// attribution (and per-group budget scaling) as the session/weekly limits
	// above, falling back to plain cost share until a family has points.
	const modelLimits: LiveModelLimit[] = modelWindows.map(({ entry, start, resetsAt }) => {
		const isFamilyEvent = (event: UsageRecord) => countsAgainstLimit(event.model, entry.model)
		const familyEvents = events.filter(isFamilyEvent)
		const split = splitByShare(
			familyEvents,
			start,
			now,
			entry.pct,
			pointsFor(entry.window, entry.model),
			calibration,
		)
		// Unlike the family's own cap above, this splits the account-wide Weekly
		// across this family and every other model, both by Weekly's rises and cost.
		const weeklyShare = splitByShare(
			events,
			weekStart,
			now,
			base.sevenDayPct,
			pointsFor('7d'),
			calibration,
			event => (isFamilyEvent(event) ? entry.model : null),
		).get(entry.model)
		const weeklyContributionPct = weeklyShare?.exactPct ?? 0
		const weeklyCostPct = weeklyShare?.costPct ?? 0
		const groupRowsFor: LiveModelLimitGroup[] = [...split.entries()].map(([id, s]) => ({
			accountPct: s.exactPct,
			budgetPct: budgetPctFor(id, split, exactPctOf),
			groupId: id,
			...labelFor(id),
			tokens: s.tokens,
		}))
		groupRowsFor.sort((a, b) => b.tokens - a.tokens)
		return {
			groups: groupRowsFor,
			label: modelLabel(entry.model),
			model: entry.model,
			// Not capped at 100: Anthropic keeps counting past a model cap and
			// "105%" is the number worth seeing. Floor at 0 only.
			pct: Math.max(0, entry.pct),
			resetsAt,
			weeklyContributionPct,
			weeklyCostPct,
			window: entry.window,
		}
	})

	// The weekly split priced every message of the window already. Monthly spend comes from the
	// pre-folded daily aggregates, priced per (day × group × model) cell the same way.
	const weekModels = [...weeklySplit.values()].flatMap(s => s.models)
	const monthK = monthKey(now)
	// Not redundant: the rows are cached a minute, so across a month boundary
	// they can still be last month's.
	const monthRows = aggRows.filter(r => r.day.startsWith(monthK))
	const spend: Spend = {
		month: {
			costUsd: monthRows.reduce((s, r) => s + costForTokens(r, r.model), 0),
			totals: sumTokens(monthRows),
		},
		week: {
			costUsd: modelsCost(weekModels),
			totals: sumTokens(weekModels.map(m => m.totals)),
		},
	}

	return {
		connected: true,
		fiveHourPoints: chartPoints('5h', fiveStart),
		groups: groupUsages,
		modelLimits,
		sessionProjection:
			fiveHourResetsAt && projectSession(pointsFor('5h'), base.fiveHourPct, fiveStart, fiveHourResetsAt, now),
		sevenDayPoints: chartPoints('7d', weekStart),
		spend,
		...base,
	}
}

function latestUse(events: UsageRecord[], keyOf: (e: UsageRecord) => string | null) {
	const latest = new Map<string | null, number>()
	for (const e of events) {
		const key = keyOf(e)
		latest.set(key, Math.max(latest.get(key) ?? 0, e.ts.getTime()))
	}
	return (key: string | null) => {
		const ms = latest.get(key)
		return ms === undefined ? null : new Date(ms).toISOString()
	}
}

/**
 * Where an account's session, weekly and per-model windows start now, and the
 * earliest of them: fresh after a weekly reset `weekStart` is minutes old while
 * `fiveStart` is hours back, and a per-model window can start earlier than both.
 */
function limitWindows(acct: ClaudeAccountRow, now: Date) {
	const fiveStart = windowStartOf(acct.fiveHourResetsAt ? new Date(acct.fiveHourResetsAt) : null, now, FIVE_H_MS)
	const weekStart = windowStartOf(acct.sevenDayResetsAt ? new Date(acct.sevenDayResetsAt) : null, now, SEVEN_D_MS)
	// Per-model limit windows (e.g. Fable weekly), clamped the same way. Entries
	// with no reported pct can't be split, so drop them up front.
	const modelWindows = (acct.modelLimits ?? [])
		.filter((m): m is StoredModelLimit & { pct: number } => m.pct != null)
		.map(m => {
			const dur = windowDurationMs(m.window) ?? SEVEN_D_MS
			const parsed = m.resetsAt ? new Date(m.resetsAt) : null
			const resetsAt = parsed && !Number.isNaN(parsed.getTime()) ? parsed : null
			const pct = windowExpired(resetsAt, now) ? 0 : m.pct
			return { entry: { ...m, pct }, resetsAt, start: windowStartOf(resetsAt, now, dur) }
		})
	const earliestStart = new Date(
		Math.min(weekStart.getTime(), fiveStart.getTime(), ...modelWindows.map(m => m.start.getTime())),
	)
	return { earliestStart, fiveStart, modelWindows, weekStart }
}

/**
 * This UTC month's daily aggregates, cached per user for a minute. Month spend
 * is their only reader: a figure that moves by cents, so it does not ride the 5s
 * live flight, where it was a second scan on every poll and every collector guard. Both sides bucket in
 * UTC, so the bound is exact; a flight in the first minute of a month may still
 * hold last month's rows, which loadLiveDashboard filters out.
 */
const cachedMonthRows = createPromiseCache(60_000, (userId: string) =>
	dailyRows(userId, new Date(`${monthKey(new Date())}-01T00:00:00.000Z`)),
)

/**
 * One flight's user-scoped loads, shared by every account view: the whole-user
 * scan of recent events, the month's daily aggregates and the group and device
 * lists are identical per view, so a fleet split over two subscriptions pays
 * the biggest hot-path scan once, not once per account.
 *
 * refreshPrices rides along because it has to finish BEFORE splitByShare: that
 * split is cost-weighted, so pricing every event off the fallback tiers would
 * hand the first dashboard of a cold process a different answer than the next
 * poll gives. It is a no-op after the first call.
 */
function loadSharedRows(
	userId: string,
	earliest: Date,
	deviceRows: Awaited<ReturnType<typeof loadDevicesWithAccounts>>,
) {
	// Keyed once by the account stamped on them: filtering per view walks every event for every account.
	const byAccount = <R extends { claudeAccountId?: string | null }>(rows: R[]) =>
		Map.groupBy(rows, r => r.claudeAccountId ?? '')
	return Promise.all([
		recentEvents(userId, earliest).then(byAccount),
		loadSplitGroups(userId),
		cachedMonthRows(userId).then(byAccount),
		deviceRows,
		refreshPrices(),
	])
}

/**
 * Cached {@link loadLiveDashboard}. Every open tab polls this every 5s and every
 * device asks for it before every prompt, while the split underneath prices each
 * message of the window. Caching the promise collapses a burst of tabs and
 * devices onto a single flight per account.
 *
 * `now` is taken when the flight starts, so a hit can be up to the TTL stale.
 * That is far inside the collector's own reporting interval, and the client
 * re-renders elapsed time from a local ticker rather than from this timestamp.
 */
export const getLiveDashboards = createPromiseCache(5000, async (userId: string) => {
	const now = new Date()
	const { views, deviceRows } = await loadAccountViews(userId)
	// One shared load per flight, lazy so a user with no reported limits still
	// loads nothing. The events start at the earliest window any view is in, not a
	// rolling week: on average half the messages to price. The 5 min slack covers
	// lag and a message still streaming across that start.
	const starts = views.flatMap(v => (v.account ? [limitWindows(v.account, now).earliestStart.getTime()] : []))
	const earliest = new Date(Math.min(now.getTime(), ...starts) - 5 * 60 * 1000)
	let flight: ReturnType<typeof loadSharedRows> | null = null
	const shared = () => (flight ??= loadSharedRows(userId, earliest, deviceRows))
	return Promise.all(views.map(view => loadLiveDashboard(view, now, shared)))
})

/** The account a device's own prompts count against. Devices that have never
 *  reported a login fall back to the first dashboard, which {@link listAccountViews}
 *  guarantees is the account absorbing them. */
export function dashboardForDevice(dashboards: LiveDashboard[], claudeAccountId: string | null): LiveDashboard {
	return dashboards.find(d => d.accountId === claudeAccountId) ?? dashboards[0]
}

/** A limit a group has used 100% of its slice of, with the blocking switch on. */
export interface GroupBlock {
	window: 'session' | 'weekly'
	/** Label ("Fable") when a per-model limit tripped, null for the account-wide ones. */
	model: string | null
	/** Of the slice, or of the dollar cap when `costLimitUsd` is set. */
	pct: number
	costLimitUsd: number | null
	resetsAt: Date | null
}

interface BlockSwitches {
	blockOnSessionLimit: boolean
	blockOnWeeklyLimit: boolean
}

/**
 * The switches the guard applies to one device, or null when it never blocks. An
 * admin's `enforcedBlocking` turns both on for every device outside a watch-only
 * group; otherwise the device's own toggle gates its group's switches.
 */
export function guardSwitches(
	enforced: boolean,
	blockingEnabled: boolean,
	group?: BlockSwitches & { watchOnly: boolean },
): BlockSwitches | null {
	if (enforced && !group?.watchOnly) {
		return { blockOnSessionLimit: true, blockOnWeeklyLimit: true }
	}
	return blockingEnabled && group ? group : null
}

/** {@link guardSwitches} for one device. Owner-scoped, so a stray cross-tenant groupId reads no switches. */
export async function loadGuardSwitches(device: Pick<Device, 'blockingEnabled' | 'groupId' | 'userId'>) {
	const [group, settings] = await Promise.all([
		device.groupId
			? db
					.select({
						blockOnSessionLimit: groups.blockOnSessionLimit,
						blockOnWeeklyLimit: groups.blockOnWeeklyLimit,
						watchOnly: groups.watchOnly,
					})
					.from(groups)
					.where(and(eq(groups.id, device.groupId), eq(groups.ownerId, device.userId)))
					.limit(1)
					.then(r => r[0])
			: undefined,
		db
			.select({ enforcedBlocking: userSettings.enforcedBlocking })
			.from(userSettings)
			.where(eq(userSettings.userId, device.userId))
			.limit(1)
			.then(r => r[0]),
	])
	return guardSwitches(settings?.enforcedBlocking ?? false, device.blockingEnabled, group)
}

/** The limit that refuses a group's prompts on one account, or null. Never on a reading older than
 *  LIMITS_STALE_MS: a frozen percentage would refuse prompts forever. */
export function deviceBlock(
	dash: Parameters<typeof groupBlock>[0] & Pick<LiveDashboard, 'reportedAt'>,
	groupId: string | null,
	switches: BlockSwitches | null,
	now: number,
) {
	const fresh = dash.reportedAt !== null && now - dash.reportedAt.getTime() <= LIMITS_STALE_MS
	return fresh && switches ? groupBlock(dash, groupId, switches) : null
}

type StackInput = Pick<
	LiveDashboard,
	'accountId' | 'connected' | 'fiveHourResetsAt' | 'reportedAt' | 'sevenDayResetsAt'
> & {
	groups: Pick<
		LiveGroupUsage,
		| 'groupId'
		| 'name'
		| 'slicePct'
		| 'watchOnly'
		| 'sessionAccountPct'
		| 'weeklyAccountPct'
		| 'sessionBudgetPct'
		| 'weeklyBudgetPct'
		| 'sessionCostUsd'
		| 'weeklyCostUsd'
		| 'sessionCostLimitUsd'
		| 'weeklyCostLimitUsd'
	>[]
	modelLimits: (Pick<LiveModelLimit, 'label' | 'model' | 'resetsAt' | 'window'> & {
		groups: Pick<LiveModelLimitGroup, 'accountPct' | 'groupId' | 'watchOnly'>[]
	})[]
}

/** The dashboard a prompt on `accountId` is measured against: the account's own, or, when the
 *  account is pooled, its provider's whole pool (stackForBlock). */
export function limitDashboard(
	dashboards: LiveDashboard[],
	pool: { id: string; provider: PoolProvider }[],
	accountId: string | null,
) {
	const provider = pool.find(a => a.id === accountId)?.provider
	if (provider === undefined) {
		return dashboardForDevice(dashboards, accountId)
	}
	const ids = new Set(pool.filter(a => a.provider === provider).map(a => a.id))
	return stackForBlock(dashboards, ids) ?? dashboardForDevice(dashboards, accountId)
}

/**
 * The accounts in `ids` as the one limit their devices spend, summed the way the web's
 * `stackPool()` draws it: points and dollars add up over the accounts, and a group's slice is
 * of the whole pool, so 10% of two accounts is 20 points. Null when none of them reported.
 *
 * `asking` is the group of the device whose request is being decided, with the slice it is set to
 * hold. A device asking the pool works on it now, whatever account it last reported itself on, so
 * its group is read against that slice even when no device of it shows on the pool's accounts.
 */
export function stackForBlock(
	dashboards: StackInput[],
	ids: Set<string>,
	asking?: { groupId: string | null; slicePct: number | null },
) {
	const own = dashboards.filter(d => d.accountId !== null && ids.has(d.accountId))
	if (own.length === 0) {
		return null
	}
	const n = own.length
	const rows = own.flatMap(d => d.groups)
	const watch = (pct: (g: (typeof rows)[number]) => number) => sumOf(rows, g => (g.watchOnly ? pct(g) : 0))
	const sessionWatch = watch(g => g.sessionAccountPct)
	const weeklyWatch = watch(g => g.weeklyAccountPct)
	const sliceOf = (groupId: string | null) => {
		const held =
			rows.find(g => g.groupId === groupId && g.slicePct !== null)?.slicePct ??
			(asking?.groupId === groupId ? asking.slicePct : null)
		return held == null ? undefined : held / 100
	}
	const stackedGroups = [...Map.groupBy(rows, g => g.groupId)].map(([groupId, mine]) => ({
		...mine[0],
		sessionBudgetPct: poolBudgetPct(
			sumOf(mine, g => g.sessionAccountPct),
			sliceOf(groupId),
			sessionWatch,
			n,
		),
		weeklyBudgetPct: poolBudgetPct(
			sumOf(mine, g => g.weeklyAccountPct),
			sliceOf(groupId),
			weeklyWatch,
			n,
		),
		sessionCostUsd: sumOf(mine, g => g.sessionCostUsd),
		weeklyCostUsd: sumOf(mine, g => g.weeklyCostUsd),
	}))
	const modelLimits = [
		...Map.groupBy(
			own.flatMap(d => d.modelLimits),
			m => m.model,
		).values(),
	].map(limits => {
		const limitRows = limits.flatMap(m => m.groups)
		const watchPoints = sumOf(limitRows, g => (g.watchOnly ? g.accountPct : 0))
		return {
			...limits[0],
			resetsAt: earliestDate(limits.map(m => m.resetsAt)),
			groups: [...Map.groupBy(limitRows, g => g.groupId)].map(([groupId, mine]) => ({
				groupId,
				budgetPct: poolBudgetPct(
					sumOf(mine, g => g.accountPct),
					sliceOf(groupId),
					watchPoints,
					limits.length,
				),
			})),
		}
	})
	const reported = own.flatMap(d => (d.reportedAt === null ? [] : [d.reportedAt.getTime()]))
	return {
		connected: own.some(d => d.connected),
		fiveHourResetsAt: earliestDate(own.map(d => d.fiveHourResetsAt)),
		groups: stackedGroups,
		modelLimits,
		reportedAt: reported.length === 0 ? null : new Date(Math.max(...reported)),
		sevenDayResetsAt: earliestDate(own.map(d => d.sevenDayResetsAt)),
	}
}

/** The dashboard with only the per-model limits `model` counts against. */
export function forModel<D extends { modelLimits: { model: string }[] }>(dash: D, model: string): D {
	return { ...dash, modelLimits: dash.modelLimits.filter(m => countsAgainstLimit(model, m.model)) }
}

function sumOf<T>(rows: T[], value: (row: T) => number) {
	let total = 0
	for (const row of rows) {
		total += value(row)
	}
	return total
}

function earliestDate(dates: (Date | null)[]) {
	const times = dates.flatMap(d => (d === null ? [] : [d.getTime()]))
	return times.length === 0 ? null : new Date(Math.min(...times))
}

/**
 * The groups as an account under an admin's `enforcedBlocking` runs them: both
 * windows block on an equal slice, so the owner can neither switch the guard off
 * nor widen a group's budget past it. A watch-only group holds no slice and is
 * left as stored, so two groups and a watch one split 50/50, not 33/33/33.
 * Applied on read, so the stored values come back once the admin lifts it.
 */
export function enforceGroups<G extends BlockSwitches & { slicePct: number; watchOnly: boolean }>(rows: G[]): G[] {
	const holders = rows.filter(g => !g.watchOnly).length
	return rows.map(g =>
		g.watchOnly ? g : { ...g, blockOnSessionLimit: true, blockOnWeeklyLimit: true, slicePct: 100 / holders },
	)
}

/** The user's groups as every split reads them. Live cards, frozen windows and
 *  the past-windows card all load through here, so they agree on the slices. */
async function loadSplitGroups(userId: string) {
	const [rows, [settings]] = await Promise.all([
		db.select().from(groups).where(eq(groups.ownerId, userId)),
		db
			.select({ enforcedBlocking: userSettings.enforcedBlocking })
			.from(userSettings)
			.where(eq(userSettings.userId, userId)),
	])
	return settings?.enforcedBlocking ? enforceGroups(rows) : rows
}

/** The slice a device's group is set to hold, as every split reads it; null for a watch-only group or none. */
export async function configuredSlice(device: Pick<Device, 'groupId' | 'userId'>) {
	if (device.groupId === null) {
		return null
	}
	const group = (await loadSplitGroups(device.userId)).find(g => g.id === device.groupId)
	return group && !group.watchOnly ? group.slicePct : null
}

/**
 * The limit that keeps a group's prompts refused, or null. Per-model limits obey
 * the switch of their window: 5h the session one, any other the weekly one.
 * With several over, the block lasts until the last of them resets, so that one
 * is reported; an unknown reset counts as the latest.
 */
export function groupBlock(
	dash: Pick<LiveDashboard, 'fiveHourResetsAt' | 'sevenDayResetsAt'> & {
		groups: Pick<
			LiveGroupUsage,
			| 'groupId'
			| 'sessionBudgetPct'
			| 'weeklyBudgetPct'
			| 'sessionCostUsd'
			| 'weeklyCostUsd'
			| 'sessionCostLimitUsd'
			| 'weeklyCostLimitUsd'
		>[]
		modelLimits: (Pick<LiveModelLimit, 'label' | 'resetsAt' | 'window'> & {
			groups: Pick<LiveModelLimitGroup, 'budgetPct' | 'groupId'>[]
		})[]
	},
	groupId: string | null,
	switches: BlockSwitches,
): GroupBlock | null {
	const usage = dash.groups.find(g => g.groupId === groupId)
	const costCap = (window: GroupBlock['window'], spent = 0, cap: number | null = null): GroupBlock[] =>
		cap === null
			? []
			: [
					{
						costLimitUsd: cap,
						model: null,
						pct: roundTenth((spent / cap) * 100),
						resetsAt: window === 'session' ? dash.fiveHourResetsAt : dash.sevenDayResetsAt,
						window,
					},
				]
	const limits: GroupBlock[] = [
		{
			costLimitUsd: null,
			model: null,
			pct: usage?.sessionBudgetPct ?? 0,
			resetsAt: dash.fiveHourResetsAt,
			window: 'session',
		},
		{
			costLimitUsd: null,
			model: null,
			pct: usage?.weeklyBudgetPct ?? 0,
			resetsAt: dash.sevenDayResetsAt,
			window: 'weekly',
		},
		...costCap('session', usage?.sessionCostUsd, usage?.sessionCostLimitUsd),
		...costCap('weekly', usage?.weeklyCostUsd, usage?.weeklyCostLimitUsd),
		...dash.modelLimits.map((m): GroupBlock => ({
			costLimitUsd: null,
			model: m.label,
			pct: m.groups.find(g => g.groupId === groupId)?.budgetPct ?? 0,
			resetsAt: m.resetsAt,
			window: m.window === '5h' ? 'session' : 'weekly',
		})),
	]
	const on = { session: switches.blockOnSessionLimit, weekly: switches.blockOnWeeklyLimit }
	const resetMs = (l: GroupBlock) => l.resetsAt?.getTime() ?? Number.POSITIVE_INFINITY
	let block: GroupBlock | null = null
	for (const l of limits) {
		if (on[l.window] && l.pct >= 100 && (!block || resetMs(l) > resetMs(block))) {
			block = l
		}
	}
	return block
}

/**
 * A group's dollar caps on accounts whose provider reports no windows (Grok): with no percentage
 * there is no slice to read and no reset to wait for, so the caps run over the last five hours and
 * seven days of what those accounts booked. `resetsAt` is when enough of that spend has aged out.
 */
export function rollingCostBlock(
	events: Pick<
		UsageRecord,
		| 'ts'
		| 'groupId'
		| 'claudeAccountId'
		| 'model'
		| 'inputTokens'
		| 'outputTokens'
		| 'cacheCreationTokens'
		| 'cacheReadTokens'
		| 'cacheCreation5mTokens'
		| 'cacheCreation1hTokens'
	>[],
	accountIds: Set<string>,
	group: { id: string; sessionCostLimitUsd: number | null; weeklyCostLimitUsd: number | null },
	switches: BlockSwitches,
	now: Date,
): GroupBlock | null {
	const spent = events
		.filter(e => e.groupId === group.id && e.claudeAccountId != null && accountIds.has(e.claudeAccountId))
		.map(e => ({ at: e.ts.getTime(), usd: costForTokens(e, e.model) }))
		.toSorted((a, b) => a.at - b.at)
	const over = (window: GroupBlock['window'], lengthMs: number, cap: number | null, on: boolean): GroupBlock[] => {
		if (!on || cap === null || cap <= 0) {
			return []
		}
		const inWindow = spent.filter(e => e.at > now.getTime() - lengthMs)
		let left = sumOf(inWindow, e => e.usd)
		if (left < cap) {
			return []
		}
		const pct = roundTenth((left / cap) * 100)
		// Oldest first: the block ends when the reply that takes the total under the cap leaves the window.
		let resetsAt: Date | null = null
		for (const e of inWindow) {
			left -= e.usd
			if (left < cap) {
				resetsAt = new Date(e.at + lengthMs)
				break
			}
		}
		return [{ costLimitUsd: cap, model: null, pct, resetsAt, window }]
	}
	const blocks = [
		...over('session', FIVE_H_MS, group.sessionCostLimitUsd, switches.blockOnSessionLimit),
		...over('weekly', SEVEN_D_MS, group.weeklyCostLimitUsd, switches.blockOnWeeklyLimit),
	]
	// As groupBlock: with both over, the one that lasts longer is the one reported.
	return blocks.toSorted((a, b) => (b.resetsAt?.getTime() ?? 0) - (a.resetsAt?.getTime() ?? 0)).at(0) ?? null
}

// The same five seconds as the live dashboards: a pool request asks before every prompt.
const recentWeek = createPromiseCache(5000, async (userId: string) => {
	const [events] = await Promise.all([
		recentEvents(userId, new Date(Date.now() - SEVEN_D_MS)),
		// Before pricing, as in loadSharedRows.
		refreshPrices(),
	])
	return events
})

/** {@link rollingCostBlock} for one device; null for a device with no group. */
export async function loadRollingCostBlock(
	device: Pick<Device, 'groupId' | 'userId'>,
	accountIds: Set<string>,
	switches: BlockSwitches,
) {
	const [events, groupRows] = await Promise.all([recentWeek(device.userId), loadSplitGroups(device.userId)])
	const group = groupRows.find(g => g.id === device.groupId)
	return group ? rollingCostBlock(events, accountIds, group, switches, new Date()) : null
}

/** How many completed windows back the past-windows card looks; the largest of
 *  its `WINDOW_COUNTS` in WindowHistory.tsx. */
const PAST_WINDOWS = 16

/** Folded token totals for one (window span × group × model) cell. Model is
 *  carried because a window's official utilization is split across groups by
 *  cost share, and cost is per model. */
export interface WindowAggRow {
	/** Start of the {@link WindowSpan} the cell belongs to, epoch ms. */
	binStart: number
	groupId: string | null
	model: string | null
	totals: TokenTotals & { cacheCreation5mTokens: number; cacheCreation1hTokens: number }
}

/** Same logical-message fold as {@link loadDailyAggregates}, but bucketed into
 *  each set's window spans (real recorded windows plus grid fillers — see
 *  {@link windowSpans}) and grouped per group+model; one result per set.
 *  A closed span is folded once and held ({@link closedUsage}), so a read costs
 *  only the spans that ended in the last day. */
async function loadWindowAggregates(userId: string, sets: WindowSet[]): Promise<WindowAggRow[][]> {
	const held = closedUsage(userId)
	const now = Date.now()
	const slots = sets.map(({ spans, view, window }) =>
		spans.map(span => {
			const key = [window, ...accountKeys(view), span.start, span.end].join('|')
			const hit = held.spans.get(key)
			return { cells: hit?.cells ?? [], key, loaded: hit !== undefined, span }
		}),
	)
	const missing = sets.map((set, i) => ({ ...set, spans: slots[i].filter(s => !s.loaded).map(s => s.span) }))
	const missingSpans = missing.flatMap(s => s.spans)
	const starts: number[] = []
	const last = Math.max(...missingSpans.map(s => s.end))
	for (let t = Math.min(...missingSpans.map(s => s.start)); t < last; t += FOLD_CHUNK_MS) {
		if (missingSpans.some(s => s.start < t + FOLD_CHUNK_MS && s.end > t)) {
			starts.push(t)
		}
	}
	const chunks = await inBatches(starts, t =>
		foldWindows(userId, missing, new Date(t), new Date(Math.min(t + FOLD_CHUNK_MS, last))),
	)
	// A span cut by a chunk's edge gets cells from both sides: they are sums, so they add up.
	for (const { cell, set, span } of chunks.flat()) {
		slots[set].find(s => s.span === span)?.cells.push(cell)
	}
	// Only what was asked for now stays: the fillers of an idle account move with every reset.
	held.spans = new Map(
		slots
			.flat()
			.filter(s => isClosed(s.span.end, now))
			.map(s => [s.key, { cells: s.cells, end: s.span.end, start: s.span.start }]),
	)
	return slots.map(set => set.flatMap(({ cells, span }) => cells.map(c => ({ ...c, binStart: span.start }))))
}

interface WindowSet {
	view: AccountView
	window: LimitWindow
	spans: WindowSpan[]
}

type WindowCell = Omit<WindowAggRow, 'binStart'>

/** The rows {@link inAccount} lets into a view, as equality keys: '' stands for unstamped (NULL),
 *  which no claude_account id can be. */
function accountKeys(view: AccountView) {
	const id = view.account?.id ?? null
	return id === null ? [''] : view.absorbsUnstamped ? [id, ''] : [id]
}

/** One stretch of {@link loadWindowAggregates}. Every set is one user's, so the fold runs once for
 *  all of them. Spans within a set don't overlap, so width_bucket over its sorted starts finds the
 *  one span a message is in. */
async function foldWindows(
	userId: string,
	sets: WindowSet[],
	since: Date,
	until: Date,
): Promise<{ cell: WindowCell; set: number; span: WindowSpan }[]> {
	const sortedSpans = sets.map(s => s.spans.toSorted((a, b) => a.start - b.start))
	const setValues: SQL[] = []
	for (const [i, { view }] of sets.entries()) {
		const sorted = sortedSpans[i]
		if (sorted.length === 0) {
			continue
		}
		const stamps = (key: 'start' | 'end') =>
			sql`ARRAY[${sql.join(
				sorted.map(s => sql`${new Date(s[key]).toISOString()}`),
				sql`, `,
			)}]::timestamptz[]`
		// Equality keys, so the join hashes.
		for (const key of accountKeys(view)) {
			setValues.push(sql`(${i}::int, ${key}, ${stamps('start')}, ${stamps('end')})`)
		}
	}
	const result = await db.execute(sql`
    WITH folded AS (
      SELECT DISTINCT ON (${FOLD_KEY})
        ${usageEvents.ts} AS ts,
        ${usageEvents.deviceId} AS device_id,
        ${GROUP_ID} AS group_id,
        ${usageEvents.claudeAccountId} AS claude_account_id,
        ${usageEvents.model} AS model,
        ${usageEvents.inputTokens} AS input_tokens,
        ${usageEvents.outputTokens} AS output_tokens,
        ${usageEvents.cacheCreationTokens} AS cache_creation_tokens,
        ${usageEvents.cacheCreation5mTokens} AS cache_creation_5m,
        ${usageEvents.cacheCreation1hTokens} AS cache_creation_1h,
        ${usageEvents.cacheReadTokens} AS cache_read_tokens
      FROM ${usageEvents}
      JOIN ${devices} d ON d.id = ${usageEvents.deviceId}
      WHERE ${usageEvents.userId} = ${userId}
        AND ${usageEvents.ts} >= ${new Date(since.getTime() - FOLD_REACH_MS).toISOString()}::timestamptz
        AND ${usageEvents.ts} < ${new Date(until.getTime() + FOLD_REACH_MS).toISOString()}::timestamptz
      ORDER BY ${FOLD_ORDER}
    )
    SELECT
      win.win_set AS set,
      k.b AS bin,
      folded.group_id AS group_id,
      folded.model AS model,
      sum(folded.input_tokens)::bigint AS input,
      sum(folded.output_tokens)::bigint AS output,
      sum(folded.cache_creation_tokens)::bigint AS cache_creation,
      sum(coalesce(folded.cache_creation_5m, 0))::bigint AS cache_creation_5m,
      sum(coalesce(folded.cache_creation_1h, 0))::bigint AS cache_creation_1h,
      sum(folded.cache_read_tokens)::bigint AS cache_read
    FROM folded
    JOIN (VALUES ${sql.join(setValues, sql`, `)}) AS win(win_set, account_key, starts, ends)
      ON win.account_key = coalesce(folded.claude_account_id, '')
    CROSS JOIN LATERAL (SELECT width_bucket(folded.ts, win.starts) AS b) k
    WHERE k.b > 0 AND folded.ts < win.ends[k.b]
      AND folded.ts >= ${since.toISOString()}::timestamptz AND folded.ts < ${until.toISOString()}::timestamptz
    GROUP BY 1, 2, 3, 4
    HAVING (
      sum(folded.input_tokens) + sum(folded.output_tokens) +
      sum(folded.cache_creation_tokens) + sum(folded.cache_read_tokens)
    ) > 0
  `)

	const rows = result as unknown as {
		set: number
		/** 1-based index into the set's sorted spans, as width_bucket counts. */
		bin: number
		group_id: string | null
		model: string | null
		input: string
		output: string
		cache_creation: string
		cache_creation_5m: string
		cache_creation_1h: string
		cache_read: string
	}[]
	return rows.map(r => {
		const totals = {
			cacheCreation1hTokens: Number(r.cache_creation_1h),
			cacheCreation5mTokens: Number(r.cache_creation_5m),
			cacheCreationTokens: Number(r.cache_creation),
			cacheReadTokens: Number(r.cache_read),
			inputTokens: Number(r.input),
			outputTokens: Number(r.output),
			totalTokens: Number(r.input) + Number(r.output) + Number(r.cache_creation) + Number(r.cache_read),
		}
		return {
			cell: { groupId: r.group_id, model: r.model, totals },
			set: r.set,
			span: sortedSpans[r.set][r.bin - 1],
		}
	})
}

/** One group's slice of a past limit window. */
export interface PastWindowGroup {
	groupId: string | null
	name: string
	color: string
	/** The group's share of the whole account limit, i.e. its cost-weighted cut
	 *  of the utilization Claude reported for the window. Null for windows that
	 *  closed without a recorded utilization sample. */
	accountPct: number | null
	/** The same cut against the group's budget slice, like the live card's
	 *  sessionBudgetPct. Slices are today's: a window from before a regroup reads
	 *  against the current split. */
	budgetPct: number | null
	/** Billable tokens (cache reads excluded). */
	tokens: number
}

/** One completed 5h / weekly window with its per-group split. */
export interface PastWindow {
	start: string
	end: string
	/** Billable tokens burned in the window, all groups. */
	tokens: number
	/** Peak account-wide utilization Claude reported while the window was open;
	 *  null when no collector sample covers it. */
	accountPct: number | null
	groups: PastWindowGroup[]
}

export interface WindowHistoryDTO {
	sessions: PastWindow[]
	weeks: PastWindow[]
}

/** Half a year: past the sixteen weekly windows the past-windows card reads back, with room to spare. */
const SAMPLE_KEEP_MS = 26 * SEVEN_D_MS

/** The 5h columns of an account Anthropic says has no 5h window. Cleared only once the stored window
 *  is over, so one odd payload mid-window cannot hide a live session meter. */
export const endedFiveHour = {
	fiveHourPct: sql`CASE WHEN ${claudeAccounts.fiveHourResetsAt} > now() THEN ${claudeAccounts.fiveHourPct} END`,
	fiveHourResetsAt: sql`CASE WHEN ${claudeAccounts.fiveHourResetsAt} > now() THEN ${claudeAccounts.fiveHourResetsAt} END`,
}

/** Record the utilization Claude reports for the window that is open right now.
 *  Kept at its maximum per window: reports are sampled, so the last one before
 *  a window closes is not necessarily the highest. No-ops without a pct or a
 *  reset instant — the reset is what dates the sample. */
export async function recordLimitSample(
	account: { id: string; userId: string },
	window: LimitWindow,
	pct: number | null | undefined,
	resetsAt: Date | null,
	client: Pick<typeof db, 'insert' | 'delete'> = db,
): Promise<void> {
	const duration = window === '5h' ? FIVE_H_MS : SEVEN_D_MS
	if (pct == null || !resetsAt) {
		return
	}
	const remaining = resetsAt.getTime() - Date.now()
	if (!(remaining > 0 && remaining <= duration)) {
		return
	}
	// Snapped to a coarse grid because the reset instant Anthropic reports for one
	// real window jitters by a second or so between reads, and windowStart is part
	// of the primary key: unsnapped, every reading inserts its own row instead of
	// raising the peak on the existing one, which is how one 5h window ended up as
	// a hundred rows that each remember one instant. Coarser than the jitter by
	// orders of magnitude and far finer than a window, so no two real windows can
	// land on the same slot.
	const windowStart = new Date(Math.round((resetsAt.getTime() - duration) / SAMPLE_GRID_MS) * SAMPLE_GRID_MS)
	await client
		.insert(limitSamples)
		.values({ claudeAccountId: account.id, peakPct: pct, userId: account.userId, window, windowStart })
		.onConflictDoUpdate({
			set: {
				peakPct: sql`greatest(${limitSamples.peakPct}, ${pct})`,
				updatedAt: new Date(),
			},
			target: [limitSamples.claudeAccountId, limitSamples.window, limitSamples.windowStart],
		})
	// Pruned on write like the change points, so the table stays bounded without a job: a device
	// that names a different reset on every post would otherwise add a row a post for ever.
	await client
		.delete(limitSamples)
		.where(
			and(
				eq(limitSamples.claudeAccountId, account.id),
				eq(limitSamples.window, window),
				lt(limitSamples.windowStart, new Date(Date.now() - SAMPLE_KEEP_MS)),
			),
		)
}

/** Append a change point when the reported percentage moved since the last one
 *  — the timestamps are what let {@link splitByShare} attribute each rise to
 *  the groups active when it happened. See {@link shouldRecordPoint} for which
 *  readings earn a row; old points are pruned on write, so the table stays
 *  bounded without a job. */
export async function recordLimitChangePoint(
	account: { extId: string | null; id: string; userId: string; modelLimits: StoredModelLimit[] | null },
	window: PointWindow,
	pct: number | null | undefined,
	at: Date,
	resetsAt: Date | null,
	// '' is the account-wide series, a model family name its own cap's series.
	model = '',
	collectorTx?: Pick<typeof db, 'insert' | 'select' | 'delete'>,
): Promise<void> {
	// The ext_id = NULL bucket can hold several logins at once (API keys, older
	// collectors). Two of them reporting different utilizations would look like one
	// account sawtoothing, inventing rises to attribute, so those accounts keep the
	// plain cost split — which reads no series shape. Enforced here rather than at
	// the call site so the rule cannot be forgotten by the next caller.
	if (pct == null || account.extId === null) {
		return
	}
	// Compare only against this window's own points, so the first reading after a
	// reset always lands even though it is lower than the previous window's peak.
	const windowStart = windowStartOf(resetsAt, at, windowDurationMs(window) ?? SEVEN_D_MS)
	const client = collectorTx ?? db
	const [prev] = await client
		.select({ pct: limitChangePoints.pct })
		.from(limitChangePoints)
		.where(
			and(
				eq(limitChangePoints.claudeAccountId, account.id),
				eq(limitChangePoints.window, window),
				eq(limitChangePoints.model, model),
				gte(limitChangePoints.at, windowStart),
			),
		)
		.orderBy(desc(limitChangePoints.at))
		.limit(1)
	if (!shouldRecordPoint(prev, pct)) {
		return
	}
	// Collector posts share a budget even across devices. The pool reads the
	// provider itself and must still record its rises after a device hit the cap.
	if (collectorTx && !reserveRows(`points:${account.id}`, DAILY_POINTS, 1)) {
		return
	}
	await client
		.insert(limitChangePoints)
		.values({ at, claudeAccountId: account.id, model, pct, userId: account.userId, window })
		.onConflictDoNothing()
	// Nothing reads past the longest window this account tracks — weekly, or a
	// longer per-model window — plus a day of clamp slack. Not scoped to this
	// series: every series ages out on the same bound, so whichever one recorded
	// a point cleans up after all of them. A model limit Anthropic stops sending
	// shrinks the bound back and its leftover points age out on the next write.
	const retainMs =
		Math.max(
			SEVEN_D_MS,
			windowDurationMs(window) ?? 0,
			...(account.modelLimits ?? []).map(m => windowDurationMs(m.window) ?? 0),
		) +
		24 * HOUR_MS
	await client
		.delete(limitChangePoints)
		.where(
			and(
				eq(limitChangePoints.claudeAccountId, account.id),
				lt(limitChangePoints.at, new Date(at.getTime() - retainMs)),
			),
		)
}

/** How long a fit stands before the next limits report refits it. The inputs
 *  only change as fast as the account is used; a day keeps the fit current
 *  without making a heavy query part of anything a user waits on. */
const CALIBRATION_TTL_MS = 24 * HOUR_MS

/** Accounts whose refit has already been attempted, and when. Failure has to be
 *  remembered as well as success: a fleet whose rises come from machines outside
 *  it never produces a calibration, and without this it would re-run the fit on
 *  every reading forever. In-process like the rest of this app's caches (see
 *  AGENTS.md) — a restart costs one extra fit per account. */
const calibrationAttempts = new Map<string, number>()

/**
 * Refit what this account's own history says about how Anthropic meters it.
 *
 * Runs off the back of a limits report rather than a scheduler: reports arrive
 * every minute from every device, so "has a day passed" is all the scheduling
 * this needs. Callers do not await it — a stale calibration is not worth
 * delaying an ingest for.
 *
 * Events are scoped by the same rule the live split uses ({@link inAccount}):
 * stamped devices always, unstamped ones only when this account's view absorbs
 * them. Anything narrower would fit weights on fewer events than the split
 * prices — and the holdout gate could never notice, since both halves would
 * miss the same events.
 */
export async function recalibrateAccount(
	account: { calibration: Calibration | null; extId: string | null; id: string; userId: string },
	now = new Date(),
): Promise<void> {
	// Unidentified accounts get no change points, so there is nothing to fit from.
	if (account.extId === null) {
		return
	}
	const last = Math.max(calibrationAttempts.get(account.id) ?? 0, Date.parse(account.calibration?.at ?? '') || 0)
	if (now.getTime() - last < CALIBRATION_TTL_MS) {
		return
	}
	calibrationAttempts.set(account.id, now.getTime())
	// Same absorption rule as the live split: does this account's view also
	// answer for never-stamped devices? (True only for a single-account fleet.)
	const views = await listAccountViews(account.userId)
	const absorbsUnstamped = views.some(v => v.account?.id === account.id && v.absorbsUnstamped)
	// The 5h series' full reach: points may be retained longer for per-model
	// windows, but the fit only reads the account-wide 5h series.
	const cutoff = new Date(now.getTime() - SEVEN_D_MS - 24 * HOUR_MS)
	const [points, events] = await Promise.all([
		db
			.select({ at: limitChangePoints.at, pct: limitChangePoints.pct })
			.from(limitChangePoints)
			.where(
				and(
					eq(limitChangePoints.claudeAccountId, account.id),
					// The 5h series only: it moves fastest, so it carries by far the most
					// rises, and the meter it tracks is the same one behind every window.
					eq(limitChangePoints.window, '5h'),
					eq(limitChangePoints.model, ''),
					gte(limitChangePoints.at, cutoff),
				),
			)
			.orderBy(desc(limitChangePoints.at))
			.limit(MAX_POINTS)
			.then(rows => rows.toReversed()),
		recentEvents(account.userId, cutoff),
		// Same reason the dashboard loader waits on it: the fit prices every event.
		// Fitting off the hardcoded fallback tiers would bake one price list into the
		// weights and then apply them against another.
		refreshPrices(),
	])
	// Null on a failed fit is a result, not an error: it clears a calibration that
	// used to hold and no longer does.
	const own = events.filter(e => inAccount({ absorbsUnstamped, account }, e.claudeAccountId ?? null))
	const fit = fitCalibration(points, own, now)
	await db.update(claudeAccounts).set({ calibration: fit }).where(eq(claudeAccounts.id, account.id))
}

/** How long after a window closes its split is frozen: collectors upload every
 *  15s, so this lets every online machine land the window's last events first. */
const FREEZE_GRACE_MS = 15 * 60 * 1000

/** Each group's share of a closed window as the live card read it at the end:
 *  budget pct against the slices held then, watch-only usage off the top. */
export function frozenSplit(
	split: Map<string | null, { exactPct: number }>,
	slices: Map<string, number>,
	watchOnly: Set<string>,
): FrozenGroupSplit[] {
	let watchPct = 0
	for (const [groupId, s] of split) {
		if (groupId !== null && watchOnly.has(groupId)) {
			watchPct += s.exactPct
		}
	}
	return [...split].map(([groupId, { exactPct }]) => {
		const slice = groupId === null ? undefined : slices.get(groupId)
		const budgetPct =
			slice === undefined ? groupBudgetPct({ exactPct }, 1) : groupBudgetPct({ exactPct }, slice, watchPct)
		return { budgetPct, exactPct, groupId }
	})
}

/**
 * Record the group split of every window of this account that closed in the last
 * day, so the past-windows card reads it the way the live card did: by delta
 * attribution, against the slices held at the time. Neither survives otherwise:
 * change points age out after a week, and slices move with every regroup.
 *
 * Runs off the back of a limits report like {@link recalibrateAccount}; a window
 * nobody reported in the day after it closed stays on the cost-share fallback
 * rather than being frozen against slices from long after it.
 */
export async function freezeClosedWindows(
	account: { calibration: Calibration | null; id: string; userId: string },
	now = new Date(),
): Promise<void> {
	const lenOf = (w: LimitWindow) => (w === '5h' ? FIVE_H_MS : SEVEN_D_MS)
	const unfrozen = await db
		.select({ peakPct: limitSamples.peakPct, window: limitSamples.window, windowStart: limitSamples.windowStart })
		.from(limitSamples)
		.where(
			and(
				eq(limitSamples.claudeAccountId, account.id),
				isNull(limitSamples.split),
				gte(limitSamples.windowStart, new Date(now.getTime() - SEVEN_D_MS - 24 * HOUR_MS)),
				lt(limitSamples.windowStart, new Date(now.getTime() - FIVE_H_MS)),
			),
		)
		.orderBy(desc(limitSamples.windowStart))
		.limit(MAX_SAMPLES)
	const due = unfrozen.filter(r => {
		const closedFor = now.getTime() - (r.windowStart.getTime() + lenOf(r.window))
		return closedFor >= FREEZE_GRACE_MS && closedFor < 24 * HOUR_MS
	})
	if (due.length === 0) {
		return
	}
	const earliest = new Date(Math.min(...due.map(r => r.windowStart.getTime())))
	const views = await listAccountViews(account.userId)
	const absorbsUnstamped = views.some(v => v.account?.id === account.id && v.absorbsUnstamped)
	const view = { absorbsUnstamped, account }
	const [groupRows, deviceRows, points, events] = await Promise.all([
		loadSplitGroups(account.userId),
		loadDevicesWithAccounts(account.userId),
		db
			.select({ at: limitChangePoints.at, pct: limitChangePoints.pct, window: limitChangePoints.window })
			.from(limitChangePoints)
			.where(
				and(
					eq(limitChangePoints.claudeAccountId, account.id),
					eq(limitChangePoints.model, ''),
					gte(limitChangePoints.at, earliest),
				),
			)
			.orderBy(desc(limitChangePoints.at))
			.limit(MAX_POINTS)
			.then(rows => rows.toReversed()),
		recentEvents(account.userId, earliest),
		refreshPrices(),
	])
	const slices = slottedGroups(
		deviceRows.filter(d => deviceInAccount(view, d)),
		groupRows,
	)
	const watchOnly = new Set(groupRows.filter(g => g.watchOnly).map(g => g.id))
	const own = events.filter(e => inAccount(view, e.claudeAccountId ?? null))
	for (const r of due) {
		const end = new Date(r.windowStart.getTime() + lenOf(r.window))
		const split = splitByShare(
			own,
			r.windowStart,
			end,
			r.peakPct,
			points.filter(p => p.window === r.window),
			account.calibration,
		)
		await db
			.update(limitSamples)
			.set({ split: frozenSplit(split, slices, watchOnly) })
			.where(
				and(
					eq(limitSamples.claudeAccountId, account.id),
					eq(limitSamples.window, r.window),
					eq(limitSamples.windowStart, r.windowStart),
					isNull(limitSamples.split),
				),
			)
	}
}
/** Recent utilization samples for one account+window at or after
 *  `since`, raw — {@link windowSpans} turns them into real window boundaries. */
async function loadWindowSamples(
	accountId: string | null,
	window: LimitWindow,
	since: Date,
	now: Date,
): Promise<{ start: number; pct: number; split?: FrozenGroupSplit[] }[]> {
	// No account row yet means nothing has ever been sampled.
	if (accountId === null) {
		return []
	}
	const rows = await db
		.select({
			peakPct: limitSamples.peakPct,
			split: limitSamples.split,
			windowStart: limitSamples.windowStart,
		})
		.from(limitSamples)
		.where(
			and(
				eq(limitSamples.claudeAccountId, accountId),
				eq(limitSamples.window, window),
				gte(limitSamples.windowStart, since),
				lt(limitSamples.windowStart, now),
			),
		)
		.orderBy(desc(limitSamples.windowStart))
		.limit(MAX_SAMPLES)
	return rows.map(r => ({
		pct: r.peakPct,
		start: new Date(r.windowStart).getTime(),
		...(r.split && { split: r.split }),
	}))
}

/** Fold span-bucketed rows into per-window group splits, newest window first.
 *  A window frozen at close ({@link freezeClosedWindows}) reads its recorded
 *  split: delta attribution with the slices of that moment, the live card's
 *  method. An unfrozen one splits its recorded utilization by cost share, so the
 *  group cells sum to the account-wide percentage. Windows with no activity are
 *  dropped; windows with activity but no recorded utilization show tokens only
 *  (accountPct null).
 *
 *  Cost share is the fallback because these windows are aggregated per span in
 *  SQL, so the per-event timeline a rise needs is long gone. `weights` still
 *  applies — a history card built on list prices would contradict the live card. */
export function buildPastWindows(
	rows: WindowAggRow[],
	spans: WindowSpan[],
	groupOf: (id: string | null) => { name: string; color: string; slice: number | undefined; watchOnly: boolean },
	weights?: BucketWeights,
): PastWindow[] {
	const byBin = new Map<number, WindowAggRow[]>()
	for (const row of rows) {
		const bin = byBin.get(row.binStart)
		if (bin) {
			bin.push(row)
		} else {
			byBin.set(row.binStart, [row])
		}
	}

	return spans
		.map(spanOf => {
			const cells = byBin.get(spanOf.start) ?? []
			const accountPct = spanOf.pct
			const byGroup = new Map<string | null, { tokens: number; cost: number }>()
			let totalCost = 0
			for (const c of cells) {
				const cur = byGroup.get(c.groupId) ?? { cost: 0, tokens: 0 }
				const cost = weights
					? weightedCost(costBuckets(c.totals, c.model), weights)
					: costForTokens(c.totals, c.model)
				cur.tokens += billableTokens(c.totals)
				cur.cost += cost
				totalCost += cost
				byGroup.set(c.groupId, cur)
			}
			const frozen = spanOf.split && new Map(spanOf.split.map(s => [s.groupId, s]))
			// A device that changed group after the freeze moves its tokens, not the
			// share recorded for the group it was in.
			for (const groupId of frozen?.keys() ?? []) {
				if (!byGroup.has(groupId)) {
					byGroup.set(groupId, { cost: 0, tokens: 0 })
				}
			}
			const exactPctOf = (cost: number) =>
				accountPct === null || totalCost === 0 ? null : accountPct * (cost / totalCost)
			let watchCost = 0
			for (const [groupId, g] of byGroup) {
				if (groupOf(groupId).watchOnly) {
					watchCost += g.cost
				}
			}
			const watchPct = exactPctOf(watchCost) ?? 0
			const shareOf = (groupId: string | null, cost: number, slice: number | undefined) => {
				if (frozen) {
					const f = frozen.get(groupId)
					return { budgetPct: f?.budgetPct ?? 0, exactPct: f?.exactPct ?? 0 }
				}
				const exactPct = exactPctOf(cost)
				if (exactPct === null) {
					return null
				}
				// No slice reads against the whole account, as on the live card.
				const budgetPct = groupBudgetPct({ exactPct }, slice ?? 1, slice === undefined ? 0 : watchPct)
				return { budgetPct, exactPct }
			}
			return {
				// Samples carry decimals; display rounds once, here at the end.
				accountPct: accountPct === null ? null : roundTenth(accountPct),
				end: new Date(spanOf.end).toISOString(),
				groups: [...byGroup.entries()]
					.map(([groupId, g]) => {
						const { name, color, slice } = groupOf(groupId)
						const share = shareOf(groupId, g.cost, slice)
						return {
							groupId,
							name,
							color,
							accountPct: share && roundTenth(share.exactPct),
							budgetPct: share && share.budgetPct,
							tokens: g.tokens,
						}
					})
					.toSorted((a, b) => b.tokens - a.tokens),
				start: new Date(spanOf.start).toISOString(),
				tokens: [...byGroup.values()].reduce((sum, g) => sum + g.tokens, 0),
			}
		})
		.filter(w => w.groups.length > 0)
}

/** The last {@link PAST_WINDOWS} completed 5h and weekly windows of each of one
 *  user's account views, split per group — the "how did we do last
 *  session/week" counterpart to the live card. One result per view, in order.
 *  Window boundaries come from the recorded utilization samples (Anthropic's
 *  windows are not on a fixed grid — see {@link windowSpans}); only time no
 *  sample covers falls back to a grid guess. */
export async function getWindowHistories(
	userId: string,
	views: AccountView[],
	now: Date,
	devicesSnapshot?: Awaited<ReturnType<typeof loadDevicesWithAccounts>>,
): Promise<WindowHistoryDTO[]> {
	const settings = await ensureSettings(userId)
	// Reach a little past the shown count: sampled windows can sit sparser than
	// the grid stride when the account idled between sessions.
	const sessionSince = new Date(now.getTime() - (PAST_WINDOWS + 2) * FIVE_H_MS)
	const weekSince = new Date(now.getTime() - (PAST_WINDOWS + 2) * SEVEN_D_MS)
	const spansPerView = await Promise.all(
		views.map(async view => {
			// Grid fillers are anchored on the reported reset instants so they match the
			// current reset phase; without a report, fall back to "now" / the configured
			// week start.
			const fiveOrigin = view.account?.fiveHourResetsAt ? new Date(view.account.fiveHourResetsAt) : now
			const weekOrigin = view.account?.sevenDayResetsAt
				? new Date(view.account.sevenDayResetsAt)
				: weekWindowStart(now, settings.weekResetWeekday, settings.weekResetHourUtc)
			const [sessionSamples, weekSamples] = await Promise.all([
				loadWindowSamples(view.account?.id ?? null, '5h', sessionSince, now),
				loadWindowSamples(view.account?.id ?? null, '7d', weekSince, now),
			])
			return {
				sessionSpans: windowSpans(sessionSamples, FIVE_H_MS, fiveOrigin, now, PAST_WINDOWS),
				weekSpans: windowSpans(weekSamples, SEVEN_D_MS, weekOrigin, now, PAST_WINDOWS),
			}
		}),
	)

	await refreshPrices()
	const [groupRows, deviceRows, aggregates] = await Promise.all([
		loadSplitGroups(userId),
		devicesSnapshot ?? loadDevicesWithAccounts(userId),
		loadWindowAggregates(
			userId,
			views.flatMap((view, i) => [
				{ spans: spansPerView[i].sessionSpans, view, window: '5h' as const },
				{ spans: spansPerView[i].weekSpans, view, window: '7d' as const },
			]),
		),
	])
	return views.map((view, i) => {
		const slotted = slottedGroups(
			deviceRows.filter(d => deviceInAccount(view, d)),
			groupRows,
		)
		const groupOf = (id: string | null) => {
			const g = id === null ? undefined : groupRows.find(x => x.id === id)
			return {
				color: g?.color ?? '#94a3b8',
				name: id === null ? 'Ungrouped' : (g?.name ?? 'Unknown'),
				slice: id === null ? undefined : slotted.get(id),
				watchOnly: g?.watchOnly ?? false,
			}
		}

		// The same weights the live card splits by, so one window cannot read two ways
		// depending on which card shows it.
		const weights = view.account?.calibration?.weights
		const { sessionSpans, weekSpans } = spansPerView[i]
		return {
			sessions: buildPastWindows(aggregates[2 * i], sessionSpans, groupOf, weights),
			weeks: buildPastWindows(aggregates[2 * i + 1], weekSpans, groupOf, weights),
		}
	})
}

/** One (UTC day × group × model × source × device) aggregate with its cost —
 *  the raw all-time series the dashboard explorer filters and charts. */
export interface HistoryRow extends DailyAggRow {
	costUsd: number
}

/** All-time history plus the labels the client needs to name its dimensions. */
export interface HistoryDTO {
	rows: HistoryRow[]
	groups: { id: string; name: string; color: string }[]
	// Revoked devices keep their history, so the explorer still lists them — and
	// says so, since two machines can share a name across a re-enrol.
	devices: { id: string; name: string; groupId: string | null; revoked: boolean }[]
}

/**
 * The all-time aggregates, cached per user for a minute so tabs opening together
 * share the first load, which folds the account's whole history (`dailyRows`).
 *
 * Only the rows are cached, never the whole `HistoryDTO`: that also carries group
 * and device names, which mutations change and then expect to see immediately
 * via `router.invalidate()`. Caching those would show a renamed group under its
 * old name, and hide a newly added device, for up to a minute.
 */
const cachedDailyRows = createPromiseCache(60_000, (userId: string) => dailyRows(userId))

export async function getHistory(userId: string): Promise<HistoryDTO> {
	await refreshPrices()
	const [rows, groupRows, deviceRows] = await Promise.all([
		cachedDailyRows(userId),
		db.select().from(groups).where(eq(groups.ownerId, userId)),
		db
			.select({ groupId: devices.groupId, id: devices.id, name: devices.name, revoked: devices.revoked })
			.from(devices)
			.where(eq(devices.userId, userId)),
	])
	return {
		devices: deviceRows,
		groups: groupRows.map(g => ({ color: g.color, id: g.id, name: g.name })),
		rows: rows.map(r => ({ ...r, costUsd: costForTokens(r, r.model) })),
	}
}

/** DTO form of a per-model limit (resetsAt → ISO). */
export interface ModelLimitDTO extends Omit<LiveModelLimit, 'resetsAt'> {
	resetsAt: string | null
}

/** JSON-serializable form of LiveDashboard (Dates → ISO) for the client poll. */
export interface DashboardDTO {
	accountId: string | null
	accountLabel: string | null
	connected: boolean
	source: 'sub' | 'api' | null
	reportedAt: string | null
	fiveHourPct: number
	hasFiveHour: boolean
	sevenDayPct: number
	fiveHourResetsAt: string | null
	sevenDayResetsAt: string | null
	sessionProjection: {
		pct: number
		fullAt: string | null
		next: { at: string; pct: number } | null
	} | null
	fiveHourPoints: { at: string; pct: number }[]
	sevenDayPoints: { at: string; pct: number }[]
	groups: LiveGroupUsage[]
	modelLimits: ModelLimitDTO[]
	spend: Spend
	weeklySurfaces: WeeklySurface[]
}

export function toDashboardDTO(d: LiveDashboard): DashboardDTO {
	return {
		accountId: d.accountId,
		accountLabel: d.accountLabel,
		connected: d.connected,
		fiveHourPct: d.fiveHourPct,
		fiveHourPoints: d.fiveHourPoints.map(p => ({ at: p.at.toISOString(), pct: p.pct })),
		fiveHourResetsAt: d.fiveHourResetsAt?.toISOString() ?? null,
		groups: d.groups,
		hasFiveHour: d.hasFiveHour,
		modelLimits: d.modelLimits.map(m => ({
			...m,
			resetsAt: m.resetsAt?.toISOString() ?? null,
		})),
		reportedAt: d.reportedAt?.toISOString() ?? null,
		sessionProjection: d.sessionProjection && {
			fullAt: d.sessionProjection.fullAt?.toISOString() ?? null,
			next: d.sessionProjection.next && {
				at: d.sessionProjection.next.at.toISOString(),
				pct: d.sessionProjection.next.pct,
			},
			pct: d.sessionProjection.pct,
		},
		sevenDayPct: d.sevenDayPct,
		sevenDayPoints: d.sevenDayPoints.map(p => ({ at: p.at.toISOString(), pct: p.pct })),
		sevenDayResetsAt: d.sevenDayResetsAt?.toISOString() ?? null,
		source: d.source,
		spend: d.spend,
		weeklySurfaces: d.weeklySurfaces,
	}
}

/** The windows page only needs account labels and whether to offer the 5h tab. Cached as long as
 *  the live dashboards, so tabs opening together share the one cold load. */
export const getPastWindows = createPromiseCache(5000, async (userId: string) => {
	const now = new Date()
	const { views, deviceRows } = await loadAccountViews(userId)
	const histories = await getWindowHistories(userId, views, now, deviceRows)
	const accounts = views.map(({ account }) => ({
		accountId: account?.id ?? null,
		accountLabel: account ? accountLabel(account) : null,
		hasFiveHour: account?.fiveHourPct != null,
	}))
	return { accounts, windows: accounts.map(({ accountId }, i) => ({ accountId, windows: histories[i] })) }
})

/** The admin overview and older clients still request both scans together. */
export async function getDashboardAnalysis(userId: string) {
	const [history, { windows }] = await Promise.all([getHistory(userId), getPastWindows(userId)])
	return { history, windows }
}

export type DashboardAnalysis = Awaited<ReturnType<typeof getDashboardAnalysis>>

/** Everything the dashboard page renders for one user, in one answer: one live
 *  card per Anthropic account (with its past windows) and the usage history. The
 *  admin's per-user view reads it, through the same queries as the dashboard. */
export async function getDashboardOverview(userId: string) {
	const [dashboards, { history, windows }] = await Promise.all([
		getLiveDashboards(userId),
		getDashboardAnalysis(userId),
	])
	const accounts = dashboards.map(dash => ({
		dash: toDashboardDTO(dash),
		windows: (windows.find(w => w.accountId === dash.accountId) ?? windows[0]).windows,
	}))
	return { accounts, history }
}

/** The user's "default" group — the oldest one, or a freshly created "Default"
 *  if the user has none a device may join. Used so a device is never left without a group. */
export async function ensureDefaultGroup(userId: string) {
	const existing = await db
		.select()
		.from(groups)
		.where(eq(groups.ownerId, userId))
		// Not watch-only where one exists: enforced blocking skips those groups.
		.orderBy(asc(groups.watchOnly), asc(groups.createdAt))
		.limit(1)
	// Only watch-only groups left: under enforced blocking none of them may take a device, as in ownedGroupId().
	if (existing[0] && !(existing[0].watchOnly && (await ensureSettings(userId)).enforcedBlocking)) {
		return existing[0]
	}
	const inserted = await db
		.insert(groups)
		.values({
			color: '#6366f1',
			id: randomUUID(),
			name: 'Default',
			ownerId: userId,
		})
		.returning()
	return inserted[0]
}

/** Move any of the user's devices that have no group into the default group.
 *  Idempotent and cheap (a no-op once every device is grouped); enforces the
 *  "no ungrouped devices" invariant for legacy rows. */
export async function backfillUngroupedDevices(userId: string): Promise<void> {
	const orphan = await db
		.select({ id: devices.id })
		.from(devices)
		.where(and(eq(devices.userId, userId), isNull(devices.groupId)))
		.limit(1)
	if (!orphan[0]) {
		return
	} // common case — nothing ungrouped, don't create a group
	const def = await ensureDefaultGroup(userId)
	await db
		.update(devices)
		.set({ groupId: def.id })
		.where(and(eq(devices.userId, userId), isNull(devices.groupId)))
	forgetAllClosedUsage(userId)
}

export async function listGroups(userId: string) {
	const counts = await db
		.select({
			count: sql<number>`count(*)::int`,
			groupId: devices.groupId,
		})
		.from(devices)
		.where(eq(devices.userId, userId))
		.groupBy(devices.groupId)
	const countMap = new Map(counts.map(c => [c.groupId, c.count]))
	const rows = await db.select().from(groups).where(eq(groups.ownerId, userId)).orderBy(desc(groups.createdAt))
	return rows.map(g => ({ ...g, deviceCount: countMap.get(g.id) ?? 0 }))
}

export async function listDevices(userId: string) {
	return (
		db
			.select({
				accountLabel: sql<string | null>`coalesce(${claudeAccounts.email}, ${claudeAccounts.orgName})`,
				blockingEnabled: devices.blockingEnabled,
				claudeAccountId: devices.claudeAccountId,
				collectorVersion: devices.collectorVersion,
				createdAt: devices.createdAt,
				groupId: devices.groupId,
				groupName: groups.name,
				hostname: devices.hostname,
				id: devices.id,
				lastSeenAt: devices.lastSeenAt,
				name: devices.name,
				notifyMode: devices.notifyMode,
				os: devices.os,
				poolEnabled: devices.poolEnabled,
				revoked: devices.revoked,
				tokenPrefix: devices.tokenPrefix,
			})
			.from(devices)
			// Owner-scoped join so a stray cross-tenant groupId can never leak a name.
			.leftJoin(groups, and(eq(devices.groupId, groups.id), eq(groups.ownerId, userId)))
			.leftJoin(
				claudeAccounts,
				and(
					eq(devices.claudeAccountId, claudeAccounts.id),
					eq(claudeAccounts.userId, userId),
					visibleAccount(),
				),
			)
			.where(eq(devices.userId, userId))
			.orderBy(desc(devices.createdAt))
	)
}
