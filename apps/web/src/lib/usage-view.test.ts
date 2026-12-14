import type { HistoryRow } from '@usagefleet/server'
import { describe, expect, it } from 'vitest'
import { axisTicks, usageView } from './usage-view'

const row = (day: string, groupId: string, inputTokens: number): HistoryRow => ({
	cacheCreation1hTokens: 0,
	cacheCreation5mTokens: 0,
	cacheCreationTokens: 0,
	cacheReadTokens: 0,
	claudeAccountId: null,
	costUsd: inputTokens / 100,
	day,
	deviceId: null,
	groupId,
	inputTokens,
	model: null,
	outputTokens: 0,
	source: null,
})

const rows = [row('2026-06-01', 'a', 50), row('2026-06-08', 'a', 100), row('2026-06-10', 'b', 300)]
const cut = (lo: string, hi: string) => usageView(rows, { dim: 'group', hi, lo, metric: 'input', today: '2026-06-10' })

describe(usageView, () => {
	it('draws a column per day, empty days included, and ranks series by the metric', () => {
		const view = cut('2026-06-07', '2026-06-10')
		expect(view?.buckets.map(b => b.sum)).toStrictEqual([0, 100, 0, 300])
		expect(view?.series.map(s => [s.key, s.trend])).toStrictEqual([
			['b', [0, 0, 0, 300]],
			['a', [0, 100, 0, 0]],
		])
		expect(view?.busiest.key).toBe('2026-06-10')
		expect(view?.activeDays).toBe(2)
	})

	it('totals the same number of days just before the period', () => {
		// Four days back from Jun 7 is Jun 3..6: the Jun 1 row is outside it.
		expect(cut('2026-06-07', '2026-06-10')?.sum).toStrictEqual({ cost: 4, metric: 400, previous: 0 })
		expect(cut('2026-06-06', '2026-06-10')?.sum.previous).toBe(50)
	})

	it('stops at today and switches to months past 92 days', () => {
		expect(cut('2026-06-09', '2026-06-30')?.buckets).toHaveLength(2)
		const year = cut('2026-01-01', '2026-06-10')
		expect(year?.monthly).toBeTruthy()
		expect(year?.buckets.at(-1)).toMatchObject({ key: '2026-06', sum: 450 })
	})

	it('is null when the period holds no row', () => {
		expect(cut('2026-05-01', '2026-05-31')).toBeNull()
	})
})

describe(axisTicks, () => {
	it('ends at or above the tallest column in at most five round lines', () => {
		expect(axisTicks(739_200)).toStrictEqual([0, 200_000, 400_000, 600_000, 800_000])
		expect(axisTicks(4)).toStrictEqual([0, 1, 2, 3, 4])
		expect(axisTicks(0)).toStrictEqual([0])
	})
})
