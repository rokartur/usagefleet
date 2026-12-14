import type { HistoryRow } from '@usagefleet/server'
import { billableTokens, bucketKeys, daySpan, recordTotal, utcDay } from '@usagefleet/shared/usage'

const DAY_MS = 864e5
/** Above this many days the trend switches from daily to monthly points. */
const MAX_DAILY_COLUMNS = 92
/** Lower bound of a period with no start: "all time", or a custom range left open. */
const OPEN_START = '0000-01-01'

// Keys only: these are the values the selects round-trip, so they stay stable
// across locales. Their labels come off the catalog at render.
export const PERIODS = ['7d', '30d', '90d', 'month', 'today', 'all', 'custom'] as const
export type PeriodKey = (typeof PERIODS)[number]

export const DIMENSIONS = ['group', 'model', 'device', 'source'] as const
export type Dim = (typeof DIMENSIONS)[number]

export const METRICS = ['billable', 'total', 'input', 'output', 'cacheRead', 'cost'] as const
export type Metric = (typeof METRICS)[number]

export const daysAgo = (n: number) => utcDay(new Date(Date.now() - n * DAY_MS))

/** [from, to] day-key bounds (inclusive); "custom" uses the date inputs. */
export function periodBounds(key: PeriodKey, from: string, to: string): [string, string] {
	const today = utcDay(new Date())
	switch (key) {
		case 'today': {
			return [today, today]
		}
		case '7d': {
			return [daysAgo(6), today]
		}
		case '30d': {
			return [daysAgo(29), today]
		}
		case '90d': {
			return [daysAgo(89), today]
		}
		case 'month': {
			return [`${today.slice(0, 7)}-01`, today]
		}
		case 'all': {
			return [OPEN_START, today]
		}
		case 'custom': {
			return [from || OPEN_START, to || today]
		}
	}
}

export function metricValue(r: HistoryRow, m: Metric): number {
	switch (m) {
		case 'cost': {
			return r.costUsd
		}
		case 'billable': {
			return billableTokens(r)
		}
		case 'total': {
			return recordTotal(r)
		}
		case 'input': {
			return r.inputTokens
		}
		case 'output': {
			return r.outputTokens
		}
		case 'cacheRead': {
			return r.cacheReadTokens
		}
	}
}

/** The row's key along one dimension; nulls map to the usual sentinels. */
export function keyOf(r: HistoryRow, dim: Dim): string {
	switch (dim) {
		case 'group': {
			return r.groupId ?? 'ungrouped'
		}
		case 'model': {
			return r.model ?? 'unknown'
		}
		case 'device': {
			return r.deviceId ?? 'unknown'
		}
		case 'source': {
			return r.source ?? 'cli'
		}
	}
}

/** Gridline values for a chart whose tallest column is `max`: round steps, five lines at most, the last at or above `max`. */
export function axisTicks(max: number): number[] {
	if (max <= 0) {
		return [0]
	}
	const magnitude = 10 ** Math.floor(Math.log10(max))
	const step = [0.2, 0.5, 1, 2].map(f => f * magnitude).find(s => max / s <= 4) ?? magnitude * 5
	const ticks = []
	for (let i = 0; i <= Math.ceil(max / step); i++) {
		ticks.push(i * step)
	}
	return ticks
}

/**
 * One period of `rows` cut along `dim`: a bucket per day (per month past {@link MAX_DAILY_COLUMNS}
 * days), a series per key with its trend, and each key's total over the same number of days just
 * before. Null when no row falls in [lo, hi]. `rows` holds every day, the previous period included.
 */
export function usageView(
	rows: HistoryRow[],
	{ lo, hi, today, dim, metric }: { lo: string; hi: string; today: string; dim: Dim; metric: Metric },
) {
	const inPeriod = rows.filter(r => r.day >= lo && r.day <= hi)
	if (inPeriod.length === 0) {
		return null
	}

	// "All time" / an open-ended custom range starts at the first active day,
	// and no range draws empty columns past today.
	const start = lo === OPEN_START ? inPeriod.reduce((m, r) => (r.day < m ? r.day : m), hi) : lo
	const end = hi < today ? hi : today
	const span = daySpan(start, end)
	const monthly = span > MAX_DAILY_COLUMNS

	// The same number of days right before the period. "All time" has none, so it shows no change.
	const startMs = Date.parse(`${start}T00:00:00Z`)
	const prevFrom = utcDay(new Date(startMs - span * DAY_MS))
	const prevTo = utcDay(new Date(startMs - DAY_MS))
	const previous = new Map<string, number>()
	for (const r of rows) {
		if (r.day >= prevFrom && r.day <= prevTo) {
			const k = keyOf(r, dim)
			previous.set(k, (previous.get(k) ?? 0) + metricValue(r, metric))
		}
	}

	const parts = new Map<string, Map<string, number>>()
	const totals = new Map<string, { cost: number; metric: number; total: number }>()
	const activeDays = new Set<string>()
	for (const r of inPeriod) {
		const k = keyOf(r, dim)
		const bk = monthly ? r.day.slice(0, 7) : r.day
		const bucket = parts.get(bk) ?? new Map<string, number>()
		bucket.set(k, (bucket.get(k) ?? 0) + metricValue(r, metric))
		parts.set(bk, bucket)
		const t = totals.get(k) ?? { cost: 0, metric: 0, total: 0 }
		t.total += recordTotal(r)
		t.cost += r.costUsd
		t.metric += metricValue(r, metric)
		totals.set(k, t)
		activeDays.add(r.day)
	}

	const buckets = bucketKeys(start, end, monthly).map(key => {
		const values = parts.get(key) ?? new Map<string, number>()
		let sum = 0
		for (const v of values.values()) {
			sum += v
		}
		return { key, sum, values }
	})
	const busiest = buckets.reduce((top, b) => (b.sum > top.sum ? b : top))

	const series = [...totals.entries()]
		.toSorted((a, b) => b[1].metric - a[1].metric || b[1].total - a[1].total)
		.map(([key, t]) => ({
			key,
			trend: buckets.map(b => b.values.get(key) ?? 0),
			previous: previous.get(key) ?? 0,
			...t,
		}))

	let sum = { cost: 0, metric: 0, previous: 0 }
	for (const s of series) {
		sum = { cost: sum.cost + s.cost, metric: sum.metric + s.metric, previous: sum.previous + s.previous }
	}
	return {
		activeDays: activeDays.size,
		buckets,
		busiest,
		comparable: lo !== OPEN_START,
		end,
		monthly,
		series,
		span,
		start,
		sum,
	}
}
