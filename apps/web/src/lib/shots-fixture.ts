// Invented dashboard data for the README screenshots (/shots) and the product
// videos (apps/videos): the real components on numbers that are nobody's, so a
// capture can never show someone's actual usage.
import type {
	DashboardDTO,
	HistoryDTO,
	HistoryRow,
	LiveGroupUsage,
	ProjectUsage,
	WindowHistoryDTO,
} from '@usagefleet/server'
import type { ModelUsage, TokenTotals } from '@usagefleet/shared/usage'
import { PROJECT_DAYS } from '@usagefleet/shared/usage'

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

const project = (
	path: string,
	groups: number[],
	billable: number,
	costUsd: number,
	prevCostUsd: number,
	hoursAgo: number,
): ProjectUsage => {
	// Ramps from the previous window's pace towards this one's, with idle days.
	const weights = Array.from({ length: PROJECT_DAYS }, (_, i) =>
		(i * 7 + billable) % 5 === 0 ? 0 : prevCostUsd + ((costUsd - prevCostUsd) * i) / PROJECT_DAYS + ((i * 13) % 7),
	)
	const sum = weights.reduce((a, w) => a + w, 0)
	return {
		billableTokens: billable,
		costUsd,
		daily: weights.map(w => (w / sum) * costUsd),
		groups: groups.map((i, rank) => ({
			color: GROUPS[i].color,
			costUsd: costUsd * (groups.length === 1 ? 1 : [0.64, 0.36][rank]),
			name: GROUPS[i].name,
		})),
		lastActive: new Date(NOW - hoursAgo * 3_600_000).toISOString(),
		mergedAs: null,
		path,
		prevCostUsd,
		totalTokens: totals(billable).totalTokens,
	}
}

export const projects: ProjectUsage[] = [
	project('/Users/you/Developer/usagefleet', [0, 1], 7_420_000, 94.1, 61.2, 0.2),
	project('/Users/you/work/billing-api', [1], 4_180_000, 52.75, 70.4, 3),
	project('/Users/you/Developer/homelab', [2], 2_960_000, 31.2, 12.9, 20),
	project('/Users/you/Developer/dotfiles', [0], 910_000, 9.84, 0, 52),
]
