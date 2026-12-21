import type { DashboardDTO, LiveGroupUsage } from '@usagefleet/server'
import { describe, expect, it } from 'vitest'
import { dashboard } from './shots-fixture'
import { outsidePct, stackPool } from './stack-pool'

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

describe(outsidePct, () => {
	it('scales unexplained usage and weekly surfaces to percent of the whole pool', () => {
		const outside = {
			...account('a', 76, []),
			fiveHourPct: 0,
			hasFiveHour: false,
			weeklySurfaces: [{ key: 'claude_code', label: 'Claude Code', pct: 60 }],
		}
		const fleet = {
			...account('b', 40, [{ ...group(laptops, 40, 20), sessionAccountPct: 8 }]),
			fiveHourPct: 12,
			hasFiveHour: true,
			weeklySurfaces: [{ key: 'claude_code', label: 'Claude Code', pct: 40 }],
		}
		const [stacked] = stackPool([outside, fleet], pool)
		expect(outsidePct(stacked)).toStrictEqual({
			session: 2,
			surfaces: [{ key: 'claude_code', label: 'Claude Code', pct: 50 }],
			week: 38,
		})
	})

	it('leaves single-account outside percentages as points out of 100 and zeroes 5h when absent', () => {
		const solo = {
			...account('c', 76, [group(laptops, 40, 50)]),
			fiveHourPct: 10,
			hasFiveHour: false,
			weeklySurfaces: [{ key: 'chats', label: 'Chats', pct: 36 }],
		}
		const [single] = stackPool([solo], [])
		expect(outsidePct(single)).toStrictEqual({
			session: 0,
			surfaces: [{ key: 'chats', label: 'Chats', pct: 36 }],
			week: 36,
		})
	})
})
