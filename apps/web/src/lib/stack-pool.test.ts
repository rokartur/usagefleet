import type { DashboardDTO, LiveGroupUsage } from '@usagefleet/server'
import { describe, expect, it } from 'vitest'
import { dashboard } from './shots-fixture'
import { stackPool } from './stack-pool'

const [laptops, desktops] = dashboard.groups
const group = (g: LiveGroupUsage, weeklyAccountPct: number, slicePct: number | null): LiveGroupUsage => ({
	...g,
	slicePct,
	weeklyAccountPct,
	weeklySliceLeftPct: slicePct,
})
const account = (accountId: string, sevenDayPct: number, groups: LiveGroupUsage[]): DashboardDTO => ({
	...dashboard,
	accountId,
	accountLabel: accountId,
	groups,
	sevenDayPct,
})

// The devices read account a, the pool served this week's replies from account b.
const a = account('a', 0, [group(laptops, 0, 50), group(desktops, 0, 50)])
const b = account('b', 44, [group(laptops, 22, null), group(desktops, 22, null)])
const pool = [
	{ id: 'a', provider: 'claude' as const },
	{ id: 'b', provider: 'claude' as const },
]

describe(stackPool, () => {
	it('folds pooled accounts into one dashboard over n x 100%', () => {
		const [stacked, ...rest] = stackPool([a, b], pool)
		expect(rest).toStrictEqual([])
		expect(stacked.limit).toBe(200)
		expect(stacked.sevenDayPct).toBe(44)
		expect(stacked.spend.week.costUsd).toBeCloseTo(2 * dashboard.spend.week.costUsd)
		expect(stacked.modelLimits[0]).toMatchObject({ limit: 200, pct: 104 })
		expect(stacked.accounts).toStrictEqual([a, b])
	})

	it('budgets each group against its slice of the whole pool', () => {
		const [stacked] = stackPool([a, b], pool)
		const laptopsPool = stacked.groups.find(g => g.groupId === laptops.groupId)
		// 22 points of one account is 11% of the pool, a half slice of it reads 22%.
		expect(laptopsPool).toMatchObject({ slicePct: 50, weeklyAccountPct: 22, weeklyBudgetPct: 22 })
		expect(stacked.groups).toHaveLength(2)
	})

	it('lists what each pooled account gives back at its reset, soonest first, skipping an unused one', () => {
		const late = { ...b, sevenDayResetsAt: '2026-01-09T10:00:00.000Z' }
		const soon = { ...account('c', 30, []), sevenDayResetsAt: '2026-01-05T10:00:00.000Z' }
		const [stacked] = stackPool([a, late, soon], [...pool, { id: 'c', provider: 'claude' }])
		expect(stacked.sevenDayResets).toStrictEqual([
			{ at: '2026-01-05T10:00:00.000Z', pct: 30 },
			{ at: '2026-01-09T10:00:00.000Z', pct: 44 },
		])
	})

	it('sums accounts that reset at the same time into one step', () => {
		const twin = { ...account('c', 30, []), sevenDayResetsAt: b.sevenDayResetsAt }
		const [stacked] = stackPool([b, twin], [...pool, { id: 'c', provider: 'claude' }])
		expect(stacked.sevenDayResets).toStrictEqual([{ at: b.sevenDayResetsAt, pct: 74 }])
	})

	it('leaves accounts outside the pool and a lone pooled account as they are', () => {
		const other = account('c', 10, [])
		const stacked = stackPool([a, other], [pool[0]])
		expect(stacked.map(d => [d.accountId, d.limit])).toStrictEqual([
			['a', 100],
			['c', 100],
		])
		expect(stacked[0].accounts).toStrictEqual([a])
	})
})
