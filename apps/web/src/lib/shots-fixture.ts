// Invented dashboard data for the README screenshots (/shots): the real components
// on numbers that are nobody's, so a capture can never show someone's actual usage.
import type { DashboardDTO, HistoryDTO, HistoryRow, LiveGroupUsage, WindowHistoryDTO } from '@usagefleet/server'
import type { ModelUsage, TokenTotals } from '@usagefleet/shared/usage'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
// Anchored to the capture time: the status line, the reset countdowns and the
// explorer's "last 30 days" all read as stale if this drifts into the past.
const NOW = Math.floor(Date.now() / MIN) * MIN

const GROUPS = [
	{ color: '#6366f1', devices: ['macbook-pro', 'thinkpad'], id: 'g-laptops', name: 'Laptops' },
	{ color: '#10b981', devices: ['studio', 'win-tower'], id: 'g-desktops', name: 'Work desktops' },
	{ color: '#06b6d4', devices: ['nuc'], id: 'g-server', name: 'Home server' },
]

/** Bucket split of one billable figure, with cache reads on top — roughly the
 *  ratios a real Claude Code day lands on. */
function totals(billable: number): TokenTotals {
	const inputTokens = Math.round(billable * 0.08)
	const outputTokens = Math.round(billable * 0.12)
	const cacheCreationTokens = billable - inputTokens - outputTokens
	const cacheReadTokens = Math.round(billable * 7.4)
	return {
		cacheCreationTokens,
		cacheReadTokens,
		inputTokens,
		outputTokens,
		totalTokens: billable + cacheReadTokens,
	}
}

const model = (id: string, label: string, billable: number): ModelUsage => ({
	billableTokens: billable,
	costUsd: billable / 100_000,
	label,
	model: id,
	requests: Math.round(billable / 20_000),
	totals: totals(billable),
})

const group = (
	i: number,
	sessionPct: number,
	weeklyPct: number,
	sessionBillable: number,
	weeklyBillable: number,
	models: ModelUsage[],
	sessionModels: ModelUsage[],
): LiveGroupUsage => ({
	color: GROUPS[i].color,
	devices: GROUPS[i].devices.map((name, d) => ({
		id: `${GROUPS[i].id}-${d}`,
		lastSeenAt: new Date(NOW - (d + 1) * 90_000).toISOString(),
		lastUsedAt: new Date(NOW - (d + 1) * 90_000).toISOString(),
		name,
	})),
	groupId: GROUPS[i].id,
	lastUsedAt: new Date(NOW - 90_000).toISOString(),
	models,
	name: GROUPS[i].name,
	// Three groups hold a slice each, so a group's points of the account are a third of its slice.
	slicePct: 100 / GROUPS.length,
	sessionSliceLeftPct: 100 / GROUPS.length,
	weeklySliceLeftPct: 100 / GROUPS.length,
	sessionAccountPct: sessionPct / GROUPS.length,
	sessionBudgetPct: sessionPct,
	// Demo data: cost share agrees with attribution, so the by-cost figure hides.
	sessionCostPct: sessionPct,
	sessionModels,
	sessionTokens: sessionBillable,
	sessionTotalTokens: totals(sessionBillable).totalTokens,
	sessionCostUsd: sessionModels.reduce((sum, m) => sum + m.costUsd, 0),
	weeklyCostUsd: models.reduce((sum, m) => sum + m.costUsd, 0),
	sessionCostLimitUsd: null,
	weeklyCostLimitUsd: i === 0 ? 150 : null,
	weeklyBudgetPct: weeklyPct,
	weeklyAccountPct: weeklyPct / GROUPS.length,
	weeklyCostPct: weeklyPct,
	weeklyTokens: weeklyBillable,
	weeklyTotalTokens: totals(weeklyBillable).totalTokens,
	watchOnly: false,
})

const liveGroups: LiveGroupUsage[] = [
	group(
		0,
		78,
		61,
		412_000,
		3_240_000,
		[model('claude-opus-4-6', 'Opus 4.6', 2_180_000), model('claude-sonnet-4-6', 'Sonnet 4.6', 1_060_000)],
		[model('claude-opus-4-6', 'Opus 4.6', 301_000), model('claude-sonnet-4-6', 'Sonnet 4.6', 111_000)],
	),
	group(
		1,
		34,
		48,
		184_000,
		2_560_000,
		[model('claude-sonnet-4-6', 'Sonnet 4.6', 1_940_000), model('claude-haiku-4-5', 'Haiku 4.5', 620_000)],
		[model('claude-sonnet-4-6', 'Sonnet 4.6', 184_000)],
	),
	group(2, 9, 22, 47_000, 1_180_000, [model('claude-haiku-4-5', 'Haiku 4.5', 1_180_000)], []),
]

const spendPeriod = (billable: number, costUsd: number) => ({ costUsd, totals: totals(billable) })

/** Readings given as [units ago, pct], oldest first. */
const points = (unit: number, readings: [number, number][]) =>
	readings.map(([ago, pct]) => ({ at: new Date(NOW - ago * unit).toISOString(), pct }))

export const dashboard: DashboardDTO = {
	accountId: 'shots-account',
	accountLabel: null,
	connected: true,
	fiveHourPct: 41,
	hasFiveHour: true,
	fiveHourPoints: points(MIN, [
		[160, 3],
		[140, 8],
		[118, 14],
		[95, 19],
		[80, 22],
		[61, 27],
		[44, 31],
		[25, 36],
		[6, 41],
	]),
	fiveHourResetsAt: new Date(NOW + 2 * HOUR + 14 * MIN).toISOString(),
	groups: liveGroups,
	// 27% an hour ago, 41% now: 50% in about 39 minutes and ~72% by the reset.
	sessionProjection: { fullAt: null, next: { at: new Date(NOW + 39 * MIN).toISOString(), pct: 50 }, pct: 72 },
	modelLimits: [
		{
			groups: liveGroups.map(g => ({
				accountPct: 52 / liveGroups.length,
				budgetPct: g.weeklyBudgetPct,
				color: g.color,
				groupId: g.groupId,
				name: g.name,
				watchOnly: g.watchOnly,
				tokens: g.weeklyTokens,
			})),
			label: 'Fable',
			model: 'fable',
			pct: 52,
			resetsAt: new Date(NOW + 3 * DAY + 9 * HOUR).toISOString(),
			weeklyContributionPct: 18,
			weeklyCostPct: 15,
			window: '7d',
		},
	],
	reportedAt: new Date(NOW - 42_000).toISOString(),
	sevenDayPct: 44,
	sevenDayPoints: points(HOUR, [
		[84, 2],
		[76, 9],
		[70, 13],
		[52, 18],
		[46, 24],
		[28, 29],
		[22, 35],
		[5, 40],
		[1, 44],
	]),
	sevenDayResetsAt: new Date(NOW + 3 * DAY + 9 * HOUR).toISOString(),
	source: 'sub',
	spend: { month: spendPeriod(31_400_000, 128.35), week: spendPeriod(6_980_000, 31.62) },
	weeklySurfaces: [],
}

/** A past window row: the account percentage split across the three groups. */
function pastWindow(startMs: number, endMs: number, accountPct: number, shares: number[], tokens: number) {
	return {
		accountPct,
		end: new Date(endMs).toISOString(),
		groups: GROUPS.map((g, i) => ({
			accountPct: Math.round(accountPct * shares[i]),
			budgetPct: Math.round(accountPct * shares[i] * GROUPS.length),
			color: g.color,
			groupId: g.id,
			name: g.name,
			tokens: Math.round(tokens * shares[i]),
		})),
		start: new Date(startMs).toISOString(),
		tokens,
	}
}

export const windows: WindowHistoryDTO = {
	sessions: [
		pastWindow(NOW - 5 * HOUR, NOW, 63, [0.52, 0.33, 0.15], 1_240_000),
		pastWindow(NOW - 10 * HOUR, NOW - 5 * HOUR, 88, [0.61, 0.27, 0.12], 1_910_000),
		pastWindow(NOW - 15 * HOUR, NOW - 10 * HOUR, 24, [0.38, 0.44, 0.18], 520_000),
		pastWindow(NOW - 20 * HOUR, NOW - 15 * HOUR, 71, [0.49, 0.36, 0.15], 1_460_000),
	],
	weeks: [
		pastWindow(NOW - 7 * DAY, NOW, 44, [0.46, 0.36, 0.18], 6_980_000),
		pastWindow(NOW - 14 * DAY, NOW - 7 * DAY, 92, [0.55, 0.31, 0.14], 12_400_000),
		pastWindow(NOW - 21 * DAY, NOW - 14 * DAY, 67, [0.41, 0.39, 0.2], 8_900_000),
	],
}

const DEVICES = [
	{ groupId: 'g-laptops', id: 'd1', name: 'macbook-pro', revoked: false },
	{ groupId: 'g-laptops', id: 'd2', name: 'thinkpad', revoked: false },
	{ groupId: 'g-desktops', id: 'd3', name: 'studio', revoked: false },
	{ groupId: 'g-desktops', id: 'd4', name: 'win-tower', revoked: false },
	// A retired machine that still owns history — the explorer marks it.
	{ groupId: 'g-server', id: 'd5', name: 'nuc', revoked: true },
]
const MODELS = ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5']
const SOURCES = ['cli', 'cli', 'desktop', 'pi']

/** 45 days of daily rows with a weekday rhythm — enough shape for the chart to
 *  look like a real account rather than noise. */
function historyRows(): HistoryRow[] {
	const rows: HistoryRow[] = []
	for (let d = 44; d >= 0; d--) {
		const date = new Date(NOW - d * DAY)
		const day = date.toISOString().slice(0, 10)
		const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6
		for (const [i, device] of DEVICES.entries()) {
			for (const [j, m] of MODELS.entries()) {
				// Deterministic pseudo-noise: no Math.random, so captures don't drift.
				const wave = 0.55 + 0.45 * Math.sin((d * 0.7 + i * 1.3 + j) * 1.1)
				const billable = Math.round((weekend ? 34_000 : 128_000) * wave * (j === 0 ? 1 : j === 1 ? 0.7 : 0.25))
				if (billable < 3000) {
					continue
				}
				const t = totals(billable)
				rows.push({
					cacheCreation1hTokens: 0,
					cacheCreation5mTokens: t.cacheCreationTokens,
					cacheCreationTokens: t.cacheCreationTokens,
					cacheReadTokens: t.cacheReadTokens,
					claudeAccountId: null,
					costUsd: +(billable / 1_000_000) * (j === 0 ? 21 : j === 1 ? 4.2 : 1.1),
					day,
					deviceId: device.id,
					groupId: device.groupId,
					inputTokens: t.inputTokens,
					model: m,
					outputTokens: t.outputTokens,
					source: SOURCES[(i + j) % SOURCES.length],
				})
			}
		}
	}
	return rows
}

export const history: HistoryDTO = {
	devices: DEVICES,
	groups: GROUPS,
	rows: historyRows(),
}

/** Six pooled accounts as [label, 5h %, week %, hours to the 5h reset]. */
const POOL_ACCOUNTS = [
	['artur@unisic.app', 92, 71, 0.7],
	['ops@bekent.pl', 64, 58, 1.9],
	['claude-03@rokartur.com', 100, 88, 0.2],
	['claude-04@rokartur.com', 18, 34, 3.7],
	['dev@unisic.app', 0, 12, 4.6],
	['team@bekent.pl', 41, 49, 3],
] as const

/** Fifteen groups as [name, slice % or null for watch-only, devices, minutes since last use,
 *  points of each account in the 5h window, then in the week, by account index]. */
const POOL_GROUPS: [string, number | null, number, number, Record<number, number>, Record<number, number>][] = [
	['Backend', 14, 6, 1, { 0: 41, 2: 52 }, { 0: 24, 2: 27 }],
	['Agents CI', 12, 8, 2, { 2: 41, 5: 32 }, { 0: 6, 2: 38, 5: 19 }],
	['Frontend', 12, 5, 2, { 0: 22, 1: 18 }, { 0: 14, 1: 10, 5: 11 }],
	['Mobile', 8, 3, 4, { 1: 21, 5: 4 }, { 1: 16, 5: 4 }],
	['Data', 8, 3, 11, { 2: 5, 3: 9 }, { 2: 12, 3: 14 }],
	['Infra', 7, 2, 25, { 1: 8, 3: 3 }, { 1: 9, 3: 5 }],
	['Research', 7, 2, 38, { 0: 12 }, { 0: 9, 3: 8, 5: 6 }],
	['QA bots', 6, 4, 1, { 1: 9 }, { 1: 8, 4: 6 }],
	['Interns', 4, 3, 60, { 0: 3, 5: 2 }, { 0: 4, 2: 7, 5: 4 }],
	['Support', 5, 2, 180, { 1: 4 }, { 1: 5, 4: 2 }],
	['Design', 5, 2, 1400, {}, { 1: 3 }],
	['Docs', 4, 1, 2900, {}, { 1: 2, 4: 1 }],
	['Marketing site', 4, 1, 4300, {}, { 4: 1 }],
	['Founders', null, 2, 1, { 0: 11 }, { 0: 9 }],
	['Home lab', null, 1, 360, { 3: 3 }, { 3: 4 }],
]
const POOL_COLORS = ['#6366f1', '#8b5cf6', '#d946ef', '#ec4899', '#f97316', '#84cc16', '#10b981', '#14b8a6', '#06b6d4']

/** One account's row for a pooled group. The pool restacks the slices and budgets from the
 *  points, so only the points, the devices and the spend have to be right. */
function poolGroup(i: number, account: number): LiveGroupUsage | null {
	const [name, slice, devices, idleMin, session, week] = POOL_GROUPS[i]
	const sessionPct = session[account] ?? 0
	const weeklyPct = week[account] ?? 0
	if (sessionPct === 0 && weeklyPct === 0) {
		return null
	}
	const lastUsedAt = new Date(NOW - idleMin * MIN).toISOString()
	// The devices sit on the first account the group spent this week.
	const home = Number(Object.keys(week)[0]) === account
	const weekly = [
		model('claude-opus-4-6', 'Opus 4.6', weeklyPct * 90_000),
		model('claude-sonnet-4-6', 'Sonnet 4.6', weeklyPct * 40_000),
	]
	const sessionModels = sessionPct > 0 ? [model('claude-opus-4-6', 'Opus 4.6', sessionPct * 15_000)] : []
	return {
		color: POOL_COLORS[i % POOL_COLORS.length],
		devices: home
			? Array.from({ length: devices }, (_, d) => ({
					id: `pool-g${i}-d${d}`,
					lastSeenAt: new Date(NOW - (d + 1) * 40_000).toISOString(),
					lastUsedAt: new Date(NOW - (idleMin + d * 7) * MIN).toISOString(),
					name: `${name.toLowerCase().replaceAll(' ', '-')}-${d + 1}`,
				}))
			: [],
		groupId: `pool-g${i}`,
		lastUsedAt,
		models: weekly,
		name,
		slicePct: slice,
		sessionSliceLeftPct: slice,
		weeklySliceLeftPct: slice,
		sessionAccountPct: sessionPct,
		sessionBudgetPct: slice === null ? sessionPct : (sessionPct / slice) * 100,
		sessionCostPct: slice === null ? sessionPct : (sessionPct / slice) * 100,
		sessionModels,
		sessionTokens: sessionPct * 15_000,
		sessionTotalTokens: totals(sessionPct * 15_000).totalTokens,
		sessionCostUsd: sessionModels.reduce((sum, m) => sum + m.costUsd, 0),
		weeklyCostUsd: weekly.reduce((sum, m) => sum + m.costUsd, 0),
		sessionCostLimitUsd: null,
		weeklyCostLimitUsd: name === 'Backend' ? 40 : null,
		weeklyAccountPct: weeklyPct,
		weeklyBudgetPct: slice === null ? weeklyPct : (weeklyPct / slice) * 100,
		weeklyCostPct: slice === null ? weeklyPct : (weeklyPct / slice) * 100,
		weeklyTokens: weeklyPct * 130_000,
		weeklyTotalTokens: totals(weeklyPct * 130_000).totalTokens,
		watchOnly: slice === null,
	}
}

export const poolAccounts: DashboardDTO[] = POOL_ACCOUNTS.map(([label, fiveHourPct, sevenDayPct, resetHours], a) => ({
	...dashboard,
	accountId: `pool-a${a}`,
	accountLabel: label,
	fiveHourPct,
	fiveHourPoints: [],
	fiveHourResetsAt: fiveHourPct > 0 ? new Date(NOW + resetHours * HOUR).toISOString() : null,
	groups: POOL_GROUPS.flatMap((_, i) => poolGroup(i, a) ?? []),
	modelLimits: [],
	sessionProjection: null,
	sevenDayPct,
	sevenDayPoints: [],
	sevenDayResetsAt: new Date(NOW + (a + 1) * 19 * HOUR).toISOString(),
	spend: {
		month: spendPeriod(sevenDayPct * 900_000, sevenDayPct * 4.1),
		week: spendPeriod(sevenDayPct * 200_000, sevenDayPct * 0.9),
	},
}))

export const pool = POOL_ACCOUNTS.map((_, a) => ({ id: `pool-a${a}`, provider: 'claude' as const }))

/** The default history's rows dealt out to the pooled groups, so every group gets a trend line. */
export const poolHistory: HistoryDTO = {
	devices: [],
	groups: [],
	rows: history.rows.map((row, i) => ({ ...row, groupId: `pool-g${i % POOL_GROUPS.length}` })),
}
