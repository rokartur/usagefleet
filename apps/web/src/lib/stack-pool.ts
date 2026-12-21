import type { DashboardDTO, LiveGroupUsage } from '@usagefleet/server'
import { roundTenth } from '@usagefleet/shared/format'
import type { ModelUsage, TokenTotals } from '@usagefleet/shared/usage'
import { poolBudgetPct, PROVIDER_NAMES } from '@usagefleet/shared/usage/pool-display'
import type { PoolProvider } from '@usagefleet/shared/usage/pool-display'

type ModelLimitDTO = DashboardDTO['modelLimits'][number]

/** One pooled account's window reset: the points of the pool it gives back. */
export interface ResetStep {
	at: string
	pct: number
}

/** `limit` in percent: one account holds 100, a pool of two 200. The reset steps are empty outside a pool;
 *  `accounts` are the dashboards folded in, the one itself outside a pool. */
export type StackedDashboard = Omit<DashboardDTO, 'modelLimits'> & {
	limit: number
	accounts: DashboardDTO[]
	fiveHourResets: ResetStep[]
	sevenDayResets: ResetStep[]
	modelLimits: (ModelLimitDTO & { limit: number; resets: ResetStep[] })[]
}

/**
 * The dashboards with each provider's pooled accounts folded into one: a device logs in through
 * the pool, so the pool is the subscription it spends. Percentages stay in points of one account
 * and sum (two accounts at 44 and 0 read 44 of 200); a group's slice is of the whole pool.
 */
export function stackPool(dashes: DashboardDTO[], pool: { id: string; provider: PoolProvider }[]): StackedDashboard[] {
	const single = (d: DashboardDTO): StackedDashboard => ({
		...d,
		limit: 100,
		accounts: [d],
		fiveHourResets: [],
		sevenDayResets: [],
		modelLimits: d.modelLimits.map(m => ({ ...m, limit: 100, resets: [] })),
	})
	const out: StackedDashboard[] = []
	const stacked = new Set<string>()
	for (const d of dashes) {
		const provider = pool.find(a => a.id === d.accountId)?.provider
		if (provider === undefined) {
			out.push(single(d))
			continue
		}
		if (stacked.has(provider)) {
			continue
		}
		stacked.add(provider)
		const ids = new Set(pool.filter(a => a.provider === provider).map(a => a.id))
		const own = dashes.filter(x => x.accountId !== null && ids.has(x.accountId))
		out.push(own.length === 1 ? single(d) : stackDashboards(own, provider))
	}
	return out
}

function stackDashboards(own: DashboardDTO[], provider: PoolProvider): StackedDashboard {
	const n = own.length
	const groups = stackGroups(
		own.flatMap(d => d.groups),
		n,
	)
	return {
		accountId: `pool:${provider}`,
		accountLabel: `${PROVIDER_NAMES[provider]} pool`,
		connected: own.some(d => d.connected),
		source: own[0].source,
		reportedAt: latest(own.map(d => d.reportedAt)),
		hasFiveHour: own.some(d => d.hasFiveHour),
		fiveHourPct: sum(own, d => d.fiveHourPct),
		sevenDayPct: sum(own, d => d.sevenDayPct),
		fiveHourResetsAt: earliest(own.map(d => d.fiveHourResetsAt)),
		sevenDayResetsAt: earliest(own.map(d => d.sevenDayResetsAt)),
		fiveHourResets: resetSteps(own.map(d => ({ at: d.fiveHourResetsAt, pct: d.fiveHourPct }))),
		sevenDayResets: resetSteps(own.map(d => ({ at: d.sevenDayResetsAt, pct: d.sevenDayPct }))),
		// shortcut: one account's projection and change points do not add up across accounts, so the pool draws bars only.
		sessionProjection: null,
		fiveHourPoints: [],
		sevenDayPoints: [],
		groups,
		modelLimits: stackModelLimits(own, groups),
		spend: {
			week: {
				costUsd: sum(own, d => d.spend.week.costUsd),
				totals: addTotals(own.map(d => d.spend.week.totals)),
			},
			month: {
				costUsd: sum(own, d => d.spend.month.costUsd),
				totals: addTotals(own.map(d => d.spend.month.totals)),
			},
		},
		weeklySurfaces: mergeBy(
			own.flatMap(d => d.weeklySurfaces),
			s => s.key,
			(a, b) => ({ ...a, pct: a.pct + b.pct }),
		),
		limit: n * 100,
		accounts: own,
	}
}

/** One row per group over the pool's `n` accounts, its budget against its slice of the whole pool. */
function stackGroups(rows: LiveGroupUsage[], n: number): LiveGroupUsage[] {
	const byGroup = Map.groupBy(rows, g => g.groupId)
	// A group holds its one slice_pct on every account a device of it is on, so the pool takes it
	// from any of them; on none, it holds no slice.
	const sliceOf = (id: string | null) => {
		const held = byGroup.get(id)?.find(g => g.slicePct !== null)?.slicePct
		return held == null ? undefined : held / 100
	}
	const watch = (pct: (g: LiveGroupUsage) => number) => sum(rows, g => (g.watchOnly ? pct(g) : 0))
	const sessionWatch = watch(g => g.sessionAccountPct)
	const weeklyWatch = watch(g => g.weeklyAccountPct)

	const out: LiveGroupUsage[] = []
	for (const [id, own] of byGroup) {
		const slice = sliceOf(id)
		const sessionAccountPct = sum(own, g => g.sessionAccountPct)
		const weeklyAccountPct = sum(own, g => g.weeklyAccountPct)
		// Cost pct is budget-scaled per account; back to points through that account's slice.
		const costPoints = (pct: (g: LiveGroupUsage) => number) => sum(own, g => (pct(g) * (g.slicePct ?? 100)) / 100)
		const devices = mergeBy(
			own.flatMap(g => g.devices),
			d => d.id,
			(a, b) => ({
				...a,
				lastSeenAt: latest([a.lastSeenAt, b.lastSeenAt]),
				lastUsedAt: latest([a.lastUsedAt, b.lastUsedAt]),
			}),
		)
		out.push({
			...own[0],
			slicePct: slice === undefined ? null : slice * 100,
			sessionSliceLeftPct: slice === undefined ? null : sliceLeft(slice, sessionWatch, n),
			weeklySliceLeftPct: slice === undefined ? null : sliceLeft(slice, weeklyWatch, n),
			sessionBudgetPct: poolBudgetPct(sessionAccountPct, slice, sessionWatch, n),
			weeklyBudgetPct: poolBudgetPct(weeklyAccountPct, slice, weeklyWatch, n),
			sessionCostPct: poolBudgetPct(
				costPoints(g => g.sessionCostPct),
				slice,
				0,
				n,
			),
			weeklyCostPct: poolBudgetPct(
				costPoints(g => g.weeklyCostPct),
				slice,
				0,
				n,
			),
			sessionAccountPct,
			weeklyAccountPct,
			devices,
			lastUsedAt: latest(own.map(g => g.lastUsedAt)),
			sessionTokens: sum(own, g => g.sessionTokens),
			weeklyTokens: sum(own, g => g.weeklyTokens),
			sessionCostUsd: sum(own, g => g.sessionCostUsd),
			weeklyCostUsd: sum(own, g => g.weeklyCostUsd),
			sessionTotalTokens: sum(own, g => g.sessionTotalTokens),
			weeklyTotalTokens: sum(own, g => g.weeklyTotalTokens),
			sessionModels: mergeModels(own.flatMap(g => g.sessionModels)),
			models: mergeModels(own.flatMap(g => g.models)),
		})
	}
	return out
}

function sliceLeft(slice: number, watchPoints: number, n: number) {
	return roundTenth(slice * Math.max(0, 100 - watchPoints / n))
}

function stackModelLimits(own: DashboardDTO[], groups: LiveGroupUsage[]) {
	const sliceOf = new Map(groups.map(g => [g.groupId, g.slicePct === null ? undefined : g.slicePct / 100]))
	const byModel = Map.groupBy(
		own.flatMap(d => d.modelLimits),
		m => m.model,
	)
	const out: StackedDashboard['modelLimits'] = []
	for (const limits of byModel.values()) {
		const n = limits.length
		const rows = limits.flatMap(m => m.groups)
		const watchPoints = sum(rows, g => (g.watchOnly ? g.accountPct : 0))
		const merged = mergeBy(
			rows,
			g => g.groupId,
			(a, b) => ({ ...a, accountPct: a.accountPct + b.accountPct, tokens: a.tokens + b.tokens }),
		)
		out.push({
			...limits[0],
			pct: sum(limits, m => m.pct),
			weeklyContributionPct: sum(limits, m => m.weeklyContributionPct),
			weeklyCostPct: sum(limits, m => m.weeklyCostPct),
			resetsAt: earliest(limits.map(m => m.resetsAt)),
			resets: resetSteps(limits.map(m => ({ at: m.resetsAt, pct: m.pct }))),
			groups: merged.map(g => ({
				...g,
				budgetPct: poolBudgetPct(g.accountPct, sliceOf.get(g.groupId), watchPoints, n),
			})),
			limit: n * 100,
		})
	}
	return out
}

function mergeModels(models: ModelUsage[]) {
	return mergeBy(
		models,
		m => m.model,
		(a, b) => ({
			...a,
			totals: addTotals([a.totals, b.totals]),
			billableTokens: a.billableTokens + b.billableTokens,
			requests: a.requests + b.requests,
			costUsd: a.costUsd + b.costUsd,
		}),
	)
}

function addTotals(all: TokenTotals[]): TokenTotals {
	return {
		cacheCreationTokens: sum(all, t => t.cacheCreationTokens),
		cacheReadTokens: sum(all, t => t.cacheReadTokens),
		inputTokens: sum(all, t => t.inputTokens),
		outputTokens: sum(all, t => t.outputTokens),
		totalTokens: sum(all, t => t.totalTokens),
	}
}

/** Rows with the same key folded into the first one's place, in first-seen order. */
function mergeBy<T, K>(rows: T[], key: (row: T) => K, merge: (a: T, b: T) => T) {
	const byKey = new Map<K, T>()
	for (const row of rows) {
		const k = key(row)
		const seen = byKey.get(k)
		byKey.set(k, seen === undefined ? row : merge(seen, row))
	}
	return [...byKey.values()]
}

function sum<T>(rows: T[], value: (row: T) => number) {
	let total = 0
	for (const row of rows) {
		total += value(row)
	}
	return total
}

// ISO strings sort as time.
export function latest(at: (string | null)[]) {
	return (
		at
			.filter(a => a !== null)
			.toSorted()
			.at(-1) ?? null
	)
}

/** What the fleet's groups did not explain, on the 0–100% scale of `dash.limit` (the same scale as
 *  the top bars): a pool of two accounts sums points to 200, so raw differences would read double. */
export function outsidePct(dash: StackedDashboard) {
	const toPct = (points: number) => (points / dash.limit) * 100
	const session = dash.hasFiveHour
		? Math.max(0, toPct(dash.fiveHourPct - sum(dash.groups, g => g.sessionAccountPct)))
		: 0
	const week = Math.max(0, toPct(dash.sevenDayPct - sum(dash.groups, g => g.weeklyAccountPct)))
	const surfaces = dash.weeklySurfaces.map(s => ({ ...s, pct: toPct(s.pct) }))
	return { session, surfaces, week }
}

/** The points the pool gets back, soonest first, accounts resetting together summed: an unused account frees nothing. */
function resetSteps(windows: { at: string | null; pct: number }[]): ResetStep[] {
	const steps: ResetStep[] = []
	for (const w of windows) {
		if (w.at !== null && w.pct > 0) {
			steps.push({ at: w.at, pct: w.pct })
		}
	}
	return mergeBy(
		steps,
		s => s.at,
		(a, b) => ({ at: a.at, pct: a.pct + b.pct }),
	).toSorted((a, b) => a.at.localeCompare(b.at))
}

function earliest(at: (string | null)[]) {
	return at.filter(a => a !== null).toSorted()[0] ?? null
}
