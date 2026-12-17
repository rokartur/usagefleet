import type { BucketWeights, Calibration, UsageRecord } from '@usagefleet/shared/usage'
import { describe, expect, it } from 'vitest'
import {
	buildPastWindows,
	deviceInAccount,
	enforceGroups,
	frozenSplit,
	groupBlock,
	groupBudgetPct,
	guardSwitches,
	rollingCostBlock,
	stackForBlock,
	shouldRecordPoint,
	sliceLeftPct,
	slottedGroups,
	splitByShare,
	windowExpired,
	windowDurationMs,
	windowStartOf,
	withAccountIds,
} from './data'
import type { WindowAggRow } from './data'

const STRIDE = 5 * 60 * 60 * 1000
const START = new Date('2026-06-18T10:00:00Z')

const cell = (groupId: string | null, model: string, billable: number): WindowAggRow => ({
	binStart: START.getTime(),
	groupId,
	model,
	totals: {
		cacheCreation1hTokens: 0,
		cacheCreation5mTokens: 0,
		cacheCreationTokens: 0,
		cacheReadTokens: 0,
		inputTokens: billable,
		outputTokens: 0,
		totalTokens: billable,
	},
})

const bucketCell = (groupId: string | null, totals: Partial<WindowAggRow['totals']>): WindowAggRow => ({
	...cell(groupId, 'claude-sonnet-4', 0),
	totals: { ...cell(groupId, 'claude-sonnet-4', 0).totals, ...totals },
})

/** What every real fit finds: list prices overcharge cache reads by more than
 *  an order of magnitude against output. */
const CHEAP_CACHE_READS: BucketWeights = { cacheRead: 0.05, cacheWrite: 1, input: 1, output: 1 }

const calibrated = (over: Partial<Calibration> = {}): Calibration => ({
	at: '2026-06-18T00:00:00.000Z',
	baselineMape: 40,
	lagMs: 0,
	mape: 10,
	weights: CHEAP_CACHE_READS,
	...over,
})

const label = (id: string | null) => ({
	color: '#fff',
	name: id ?? 'Ungrouped',
	slice: undefined,
	watchOnly: false,
})
const build = (rows: WindowAggRow[], pct: number | null) =>
	buildPastWindows(rows, [{ end: START.getTime() + STRIDE, pct, start: START.getTime() }], label)

describe(buildPastWindows, () => {
	it("splits the window's reported utilization across groups by cost share", () => {
		// Same token count, but opus costs 5x sonnet — so it eats 5/6 of the 60%.
		const [w] = build([cell('a', 'claude-opus-4', 1_000_000), cell('b', 'claude-sonnet-4', 1_000_000)], 60)
		expect(w.accountPct).toBe(60)
		expect(w.groups).toStrictEqual([
			{
				accountPct: 50,
				budgetPct: 50,
				color: '#fff',
				groupId: 'a',
				name: 'a',
				tokens: 1_000_000,
			},
			{
				accountPct: 10,
				budgetPct: 10,
				color: '#fff',
				groupId: 'b',
				name: 'b',
				tokens: 1_000_000,
			},
		])
	})

	it('reports tokens without a percentage when no sample covers the window', () => {
		const [w] = build([cell('a', 'claude-sonnet-4', 500_000)], null)
		expect(w.accountPct).toBeNull()
		expect(w.groups[0]).toMatchObject({ accountPct: null, tokens: 500_000 })
	})

	it('drops windows with no activity', () => {
		expect(build([], 40)).toStrictEqual([])
	})

	it('reads each slotted group against its slice of what watch-only groups left', () => {
		// 60% split evenly: watch takes 20, the two half-slice groups 20 each of the 80 left.
		const groupOf = (id: string | null) => ({
			...label(id),
			slice: id === 'w' ? undefined : 1 / 2,
			watchOnly: id === 'w',
		})
		const rows = ['a', 'b', 'w'].map(id => cell(id, 'claude-sonnet-4', 1_000_000))
		const [w] = buildPastWindows(
			rows,
			[{ end: START.getTime() + STRIDE, pct: 60, start: START.getTime() }],
			groupOf,
		)
		expect(Object.fromEntries(w.groups.map(g => [g.groupId, g.budgetPct]))).toStrictEqual({ a: 50, b: 50, w: 20 })
	})

	it('splits by the same fitted weights the live card uses', () => {
		// 1M sonnet output and 50M cache reads cost the same $15 at list price, so
		// list prices call this window an even split. The account's own history says
		// cache reads barely move the meter — and the history card cannot contradict
		// the live card sitting above it on the same window.
		const rows = [bucketCell('a', { outputTokens: 1_000_000 }), bucketCell('b', { cacheReadTokens: 50_000_000 })]
		const spans = [{ end: START.getTime() + STRIDE, pct: 60, start: START.getTime() }]
		expect(buildPastWindows(rows, spans, label)[0].groups.map(g => g.accountPct)).toStrictEqual([30, 30])
		const [w] = buildPastWindows(rows, spans, label, CHEAP_CACHE_READS)
		expect(w.groups.find(g => g.groupId === 'a')?.accountPct).toBe(57.1)
		expect(w.groups.find(g => g.groupId === 'b')?.accountPct).toBe(2.9)
	})

	it('reads a frozen split as recorded, not by cost share or today slices', () => {
		// Equal cost would say 30/30 and no slice would leave budget = account share;
		// the split frozen at close says otherwise, and 10 points stayed unexplained.
		// Group c only uploaded after the freeze, so it holds none of the window.
		const rows = ['a', 'b', 'c'].map(id => cell(id, 'claude-sonnet-4', 1_000_000))
		const split = [
			{ budgetPct: 90, exactPct: 45, groupId: 'a' },
			{ budgetPct: 10, exactPct: 5, groupId: 'b' },
		]
		const [w] = buildPastWindows(
			rows,
			[{ end: START.getTime() + STRIDE, pct: 60, split, start: START.getTime() }],
			label,
		)
		expect(w.groups.map(g => [g.groupId, g.accountPct, g.budgetPct])).toStrictEqual([
			['a', 45, 90],
			['b', 5, 10],
			['c', 0, 0],
		])
	})
})

const WIN_START = new Date('2026-06-18T10:00:00Z')
const NOW = new Date('2026-06-18T14:00:00Z')

let seq = 0
/** One folded message: `at` defaults inside the window, tokens are all input so
 *  cost tracks the model's input price. */
const ev = (groupId: string | null, model: string, inputTokens: number, at = new Date('2026-06-18T12:00:00Z')) => {
	seq += 1
	return {
		cacheCreationTokens: 0,
		cacheReadTokens: 0,
		groupId,
		inputTokens,
		messageId: `m${seq}`,
		model,
		outputTokens: 0,
		requestId: null,
		ts: at,
		uuid: `u${seq}`,
	} satisfies UsageRecord
}

const split = (events: UsageRecord[], officialPct: number) => splitByShare(events, WIN_START, NOW, officialPct)

describe(splitByShare, () => {
	it('weighs each group by cost, not by token count', () => {
		// Same tokens, but opus input costs 5x sonnet — so it takes 5/6 of the 60%.
		const s = split([ev('a', 'claude-opus-4', 1_000_000), ev('b', 'claude-sonnet-4', 1_000_000)], 60)
		expect(s.get('a')?.exactPct).toBeCloseTo(50, 6)
		expect(s.get('b')?.exactPct).toBeCloseTo(10, 6)
	})

	it('gives the whole account percentage to a lone group', () => {
		const s = split([ev('a', 'claude-sonnet-4', 1_000_000)], 73)
		expect(s.get('a')?.exactPct).toBeCloseTo(73, 6)
		// One group holding the whole account reads 100% of its own budget slice.
		expect(groupBudgetPct(s.get('a'), 1)).toBe(73)
	})

	it("lets a group exceed 100% of its slice when it eats another's", () => {
		// 'a' spends 3x 'b', so with two groups it is well past its half.
		const s = split([ev('a', 'claude-sonnet-4', 3_000_000), ev('b', 'claude-sonnet-4', 1_000_000)], 80)
		expect(groupBudgetPct(s.get('a'), 1 / 2)).toBe(120)
		expect(groupBudgetPct(s.get('b'), 1 / 2)).toBe(40)
	})

	it('keeps exactPct unrounded so the budget scale rounds only once', () => {
		// 1% across 10 equal groups is 0.1 each; rounding here would floor it to 0
		// and the whole dashboard would read 0% instead of 1%.
		const events = Array.from({ length: 10 }, (_, i) => ev(`g${i}`, 'claude-sonnet-4', 1_000_000))
		const s = split(events, 1)
		expect(s.get('g0')?.exactPct).toBeCloseTo(0.1, 6)
		expect(groupBudgetPct(s.get('g0'), 1 / 10)).toBe(1)
	})

	it('reports zero share when the window has usage but no priceable cost', () => {
		// A zero-token message has no cost, so there is nothing to weigh the split
		// by. Every group reads 0 rather than the account's percentage.
		const s = split([ev('a', 'claude-sonnet-4', 0)], 40)
		expect(s.get('a')?.exactPct).toBe(0)
		expect(s.get('a')?.tokens).toBe(0)
	})

	it('counts only events inside the window', () => {
		const s = split(
			[
				ev('a', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T09:59:59Z')), // before
				ev('a', 'claude-sonnet-4', 5_000_000, new Date('2026-06-18T14:00:01Z')), // after
				ev('b', 'claude-sonnet-4', 1_000_000),
			],
			50,
		)
		expect(s.get('a')).toBeUndefined()
		expect(s.get('b')?.exactPct).toBeCloseTo(50, 6)
	})

	it('folds streamed segments instead of summing them', () => {
		// Two rows of one logical message: the largest wins, they do not add up.
		const a = ev('a', 'claude-sonnet-4', 400_000)
		const b = { ...ev('a', 'claude-sonnet-4', 1_000_000), messageId: a.messageId, requestId: a.requestId }
		expect(split([a, b], 50).get('a')?.tokens).toBe(1_000_000)
	})

	it('keys loose devices under null rather than dropping them', () => {
		const s = split([ev(null, 'claude-sonnet-4', 1_000_000)], 30)
		expect(s.get(null)?.exactPct).toBeCloseTo(30, 6)
	})

	const pt = (at: string, pct: number) => ({ at: new Date(at), pct })

	it('attributes each recorded rise to the groups active in its interval', () => {
		// b's events cost 9× a's, but the readings say the pct rose 30 while only a
		// worked and 20 while only b did — time beats cost.
		const s = splitByShare(
			[
				ev('a', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T10:30:00Z')),
				ev('b', 'claude-sonnet-4', 9_000_000, new Date('2026-06-18T13:30:00Z')),
			],
			WIN_START,
			NOW,
			50,
			[pt('2026-06-18T11:00:00Z', 30), pt('2026-06-18T14:00:00Z', 50)],
		)
		expect(s.get('a')?.exactPct).toBeCloseTo(30, 6)
		expect(s.get('b')?.exactPct).toBeCloseTo(20, 6)
	})

	it('splits only what was used after an early reset', () => {
		// a filled the window to 100 by 11:00, then Anthropic reset it early; the 28%
		// now shown is all b's, recorded as the drop at 13:00 plus one rise after.
		const s = splitByShare(
			[
				ev('a', 'claude-sonnet-4', 9_000_000, new Date('2026-06-18T10:30:00Z')),
				ev('b', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T12:00:00Z')),
				ev('b', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T13:30:00Z')),
			],
			WIN_START,
			NOW,
			28,
			[pt('2026-06-18T11:00:00Z', 100), pt('2026-06-18T13:00:00Z', 20), pt('2026-06-18T14:00:00Z', 28)],
		)
		expect(s.get('a')?.exactPct ?? 0).toBeCloseTo(0, 6)
		expect(s.get('b')?.exactPct).toBeCloseTo(28, 6)
	})

	it('attributes the headline across a caller-supplied model key', () => {
		const s = splitByShare(
			[
				ev('a', 'claude-fable-1', 3_000_000, new Date('2026-06-18T10:30:00Z')),
				ev('b', 'claude-sonnet-4', 10_000_000, new Date('2026-06-18T13:30:00Z')),
			],
			WIN_START,
			NOW,
			50,
			[pt('2026-06-18T11:00:00Z', 30), pt('2026-06-18T14:00:00Z', 50)],
			undefined,
			event => (event.model?.includes('fable') ? 'fable' : null),
		)
		expect(s.get('fable')?.exactPct).toBeCloseTo(30, 6)
		// 3M Fable input ($10/M) equals 10M Sonnet input ($3/M).
		expect(s.get('fable')?.costPct).toBeCloseTo(25, 6)
		expect(s.get(null)?.exactPct).toBeCloseTo(20, 6)
	})

	it('leaves a rise no monitored event explains outside the groups', () => {
		// The account hit 40% before any monitored event existed; only the last 10pp
		// has events behind it, split 3:1 by cost. The other 40 was burned elsewhere.
		const s = splitByShare(
			[
				ev('a', 'claude-sonnet-4', 3_000_000, new Date('2026-06-18T13:00:00Z')),
				ev('b', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T13:30:00Z')),
			],
			WIN_START,
			NOW,
			50,
			[pt('2026-06-18T11:00:00Z', 40)],
		)
		expect(s.get('a')?.exactPct).toBeCloseTo(7.5, 6)
		expect(s.get('b')?.exactPct).toBeCloseTo(2.5, 6)
		expect(s.size).toBe(2)
	})

	it('gives a lone prompt only the rise it sat in, not the whole account', () => {
		// Someone outside the fleet climbed the account to 11%; one prompt then moved it to 12%.
		const s = splitByShare(
			[ev('a', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T13:30:00Z'))],
			WIN_START,
			NOW,
			12,
			[pt('2026-06-18T12:00:00Z', 11), pt('2026-06-18T13:40:00Z', 12)],
		)
		expect(s.get('a')?.exactPct).toBeCloseTo(1, 6)
	})

	it('attributes nothing when readings exist but no rise has events behind it', () => {
		// The prompt is newer than the last reading, so no recorded rise can be its yet.
		const s = splitByShare(
			[ev('a', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T13:30:00Z'))],
			WIN_START,
			NOW,
			12,
			[pt('2026-06-18T12:00:00Z', 12)],
		)
		expect(s.get('a')?.exactPct).toBe(0)
	})

	it('degrades to the whole-window cost split when no readings exist', () => {
		// Empty points → one synthetic interval spanning the window → the classic
		// cost weighting (opus input costs 5× sonnet).
		const s = splitByShare(
			[ev('a', 'claude-opus-4', 1_000_000), ev('b', 'claude-sonnet-4', 1_000_000)],
			WIN_START,
			NOW,
			60,
			[],
		)
		expect(s.get('a')?.exactPct).toBeCloseTo(50, 6)
		expect(s.get('b')?.exactPct).toBeCloseTo(10, 6)
	})

	it('merges readings closer together than one device poll', () => {
		// Three devices read Anthropic seconds apart and post the same climb; the
		// boundaries between their readings are which machine answered first, not
		// when the usage happened. Unmerged, a would own only the hairline interval
		// its event fell in and b's earlier 5pp would weigh as much as a's climb.
		const s = splitByShare(
			[
				ev('a', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T10:30:30Z')),
				ev('b', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T10:10:00Z')),
			],
			WIN_START,
			NOW,
			20,
			[
				pt('2026-06-18T10:30:00Z', 5),
				pt('2026-06-18T10:30:20Z', 10),
				pt('2026-06-18T10:30:40Z', 15),
				pt('2026-06-18T10:31:00Z', 20),
			],
		)
		expect(s.get('a')?.exactPct).toBeCloseTo(15, 6)
		expect(s.get('b')?.exactPct).toBeCloseTo(5, 6)
	})

	it('attributes minute-apart rises separately instead of pooling them', () => {
		// a worked for one minute out of six. The old five-minute merge fused all
		// readings from 10:30 on into one interval and handed a that entire climb; at
		// poll resolution a owns only the minute it was running, the same 5pp b owns.
		const s = splitByShare(
			[
				ev('a', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T10:31:30Z')),
				ev('b', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T10:10:00Z')),
			],
			WIN_START,
			NOW,
			20,
			[
				pt('2026-06-18T10:30:00Z', 5),
				pt('2026-06-18T10:31:00Z', 10),
				pt('2026-06-18T10:32:00Z', 15),
				pt('2026-06-18T10:36:00Z', 20),
			],
		)
		expect(s.get('a')?.exactPct).toBeCloseTo(5, 6)
		expect(s.get('b')?.exactPct).toBeCloseTo(5, 6)
	})

	it('gives a falling interval no weight and keeps its events out of the next one', () => {
		// The account corrected 40 → 35 before climbing to 45. b worked only during
		// that fall, so it explains nothing; a and c share the two real rises (40
		// and 10) normalized onto the official 30. A fall of 10+ is an early reset.
		const s = splitByShare(
			[
				ev('a', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T10:30:00Z')),
				ev('b', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T11:30:00Z')),
				ev('c', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T12:30:00Z')),
			],
			WIN_START,
			NOW,
			30,
			[pt('2026-06-18T11:00:00Z', 40), pt('2026-06-18T12:00:00Z', 35), pt('2026-06-18T13:00:00Z', 45)],
		)
		expect(s.get('a')?.exactPct).toBeCloseTo(24, 6)
		expect(s.get('c')?.exactPct).toBeCloseTo(6, 6)
		expect(s.get('b')?.exactPct).toBe(0)
	})

	it('re-prices events with the fitted weights instead of list prices', () => {
		// 1M sonnet output and 50M cache reads both cost $15 at list price, so list
		// prices split the account down the middle. The account's own rises say cache
		// reads move the meter 20× less than that, which all but erases b's half.
		const events = [
			{ ...ev('a', 'claude-sonnet-4', 0), outputTokens: 1_000_000 },
			{ ...ev('b', 'claude-sonnet-4', 0), cacheReadTokens: 50_000_000 },
		]
		expect(splitByShare(events, WIN_START, NOW, 60).get('b')?.exactPct).toBeCloseTo(30, 6)
		const s = splitByShare(events, WIN_START, NOW, 60, undefined, calibrated())
		expect(s.get('a')?.exactPct).toBeCloseTo((60 * 15) / 15.75, 6)
		expect(s.get('b')?.exactPct).toBeCloseTo((60 * 0.75) / 15.75, 6)
	})

	it('shifts events by the fitted meter lag before matching them to a rise', () => {
		// a stopped a minute before the reading, b started a minute after it, and the
		// whole 20pp climb surfaced two minutes later still. Taken at face value the
		// climb belongs to b; shifted by the delay this account actually shows, it is
		// a's — which is the entire point of fitting the lag.
		const events = [
			ev('a', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T10:59:00Z')),
			ev('b', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T11:01:00Z')),
		]
		const points = [pt('2026-06-18T11:00:00Z', 0), pt('2026-06-18T11:02:00Z', 20)]
		const noLag = splitByShare(events, WIN_START, NOW, 20, points)
		expect(noLag.get('b')?.exactPct).toBeCloseTo(20, 6)
		const lagged = splitByShare(events, WIN_START, NOW, 20, points, calibrated({ lagMs: 120_000 }))
		expect(lagged.get('a')?.exactPct).toBeCloseTo(20, 6)
		expect(lagged.get('b')?.exactPct).toBe(0)
	})

	it('places a long response at its start when the fitted anchor says so', () => {
		// a's response streamed from 10:58 to 11:03 and the 20pp it cost surfaced at
		// the 11:00 reading, while b sent one small prompt. Anchored at its end (the
		// default) a's cost lands after the rise, which then reads as b's; anchored at
		// its start, as this account's fit found, the rise splits by cost inside the
		// interval and is almost entirely a's.
		const events = [
			{
				...ev('a', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T11:03:00Z')),
				startedAt: new Date('2026-06-18T10:58:00Z'),
			},
			ev('b', 'claude-sonnet-4', 1000, new Date('2026-06-18T10:59:00Z')),
		]
		const points = [pt('2026-06-18T10:57:00Z', 0), pt('2026-06-18T11:00:00Z', 20)]
		expect(splitByShare(events, WIN_START, NOW, 20, points).get('b')?.exactPct).toBeCloseTo(20, 6)
		const s = splitByShare(events, WIN_START, NOW, 20, points, calibrated({ anchor: 'start' }))
		expect(s.get('a')?.exactPct).toBeCloseTo((20 * 1_000_000) / 1_001_000, 6)
		expect(s.get('b')?.exactPct).toBeCloseTo((20 * 1000) / 1_001_000, 6)
	})

	it('caps a backlogged device at the rises of the intervals it worked in', () => {
		// Why per-model limits record change points too: `late` uploads a day's worth
		// of events at once, dwarfing `live` on cost. Whole-window cost share lets that
		// backlog rewrite the entire window and flip who leads; delta attribution can
		// only hand it the 10pp that actually accrued while it was working.
		const events = [
			ev('late', 'claude-sonnet-4', 9_000_000, new Date('2026-06-18T10:30:00Z')),
			ev('live', 'claude-sonnet-4', 1_000_000, new Date('2026-06-18T13:30:00Z')),
		]
		const byCost = splitByShare(events, WIN_START, NOW, 50)
		expect(byCost.get('late')?.exactPct).toBeCloseTo(45, 6)

		const byRise = splitByShare(events, WIN_START, NOW, 50, [
			pt('2026-06-18T11:00:00Z', 10),
			pt('2026-06-18T14:00:00Z', 50),
		])
		expect(byRise.get('late')?.exactPct).toBeCloseTo(10, 6)
		expect(byRise.get('live')?.exactPct).toBeCloseTo(40, 6)
		// costPct keeps reading the plain cost share even while rises drive exactPct
		// — it is the "by cost" second opinion the group table shows.
		expect(byRise.get('late')?.costPct).toBeCloseTo(45, 6)
		expect(byRise.get('live')?.costPct).toBeCloseTo(5, 6)
	})
})

describe(windowDurationMs, () => {
	it('bounds the scan and retention of legacy model windows to 31 days', () => {
		expect(windowDurationMs('31d')).toBe(31 * 24 * 60 * 60 * 1000)
		expect(windowDurationMs('1m')).toBe(30 * 24 * 60 * 60 * 1000)
		for (const key of ['745h', '32d', '5w', '999m']) {
			expect(windowDurationMs(key)).toBeNull()
		}
	})

	it('reads the count and the unit', () => {
		expect(windowDurationMs('5h')).toBe(5 * 60 * 60 * 1000)
		expect(windowDurationMs('7d')).toBe(7 * 24 * 60 * 60 * 1000)
	})

	it('has no length for a window of zero, which would otherwise divide a window start by 0', () => {
		expect(windowDurationMs('0h')).toBeNull()
		expect(windowDurationMs('000d')).toBeNull()
		expect(windowDurationMs('week')).toBeNull()
	})
})

describe(windowStartOf, () => {
	const NOON = new Date('2026-06-18T12:00:00Z')
	const HOUR = 60 * 60 * 1000

	it('starts the window one length before the reported reset', () => {
		expect(windowStartOf(new Date('2026-06-18T14:00:00Z'), NOON, 5 * HOUR)).toStrictEqual(
			new Date('2026-06-18T09:00:00Z'),
		)
	})

	it('opens the current window at a reset that has already passed', () => {
		// The collector has not reported since the window turned over. The rolling
		// window would drag in events from the one that just closed; the reset is
		// exactly where the live window began.
		expect(windowStartOf(new Date('2026-06-18T09:00:00Z'), NOON, 5 * HOUR)).toStrictEqual(
			new Date('2026-06-18T09:00:00Z'),
		)
		// Several windows without a report: step forward by whole windows.
		expect(windowStartOf(new Date('2026-06-18T00:30:00Z'), NOON, 5 * HOUR)).toStrictEqual(
			new Date('2026-06-18T10:30:00Z'),
		)
		expect(windowStartOf(null, NOON, 5 * HOUR)).toStrictEqual(new Date('2026-06-18T07:00:00Z'))
	})

	it('expires a window only once its own reset passes', () => {
		// The 5h and the weekly reset at different times of day, so the weekly
		// percentage keeps standing for the hour after the 5h one has turned over.
		expect(windowExpired(new Date('2026-06-18T11:30:00Z'), NOON)).toBeTruthy()
		expect(windowExpired(new Date('2026-06-18T12:40:00Z'), NOON)).toBeFalsy()
		expect(windowExpired(null, NOON)).toBeFalsy()
	})

	it('rejects a reset further ahead than one whole window', () => {
		// resetsAt is device-reported and range-checked nowhere on the way in. Taken
		// literally it would open the window in the future, leaving it empty, and the
		// account's entire percentage would have no group to split it over.
		expect(windowStartOf(new Date('2026-06-19T12:00:00Z'), NOON, 5 * HOUR)).toStrictEqual(
			new Date('2026-06-18T07:00:00Z'),
		)
		// Exactly one window ahead is the legitimate boundary: a window that just
		// opened, so it must survive.
		expect(windowStartOf(new Date('2026-06-18T17:00:00Z'), NOON, 5 * HOUR)).toStrictEqual(NOON)
	})
})

describe(shouldRecordPoint, () => {
	const prev = { pct: 40 }

	it("records the window's first reading whatever it says", () => {
		// After a reset the caller scopes prev to the new window, so this is how the
		// floor gets in despite being far below the previous window's peak.
		expect(shouldRecordPoint(undefined, 2)).toBeTruthy()
	})

	it('refuses a fall, so an out-of-order post cannot fabricate a rise', () => {
		// Two devices read Anthropic moments apart and their posts land reversed.
		// Storing the dip would make the recovery back to 40 read as a second rise.
		expect(shouldRecordPoint(prev, 39.8)).toBeFalsy()
		expect(shouldRecordPoint(prev, 40)).toBeFalsy()
	})

	it('records every rise, however soon after the last one', () => {
		// Rises used to be thinned to five minutes here, which threw away a quarter
		// of them; readings too close to attribute apart are merged at read time now,
		// where a better-calibrated read can still change its mind about them.
		expect(shouldRecordPoint(prev, 45)).toBeTruthy()
	})

	it('records a fall deep enough to be an early reset', () => {
		// Anthropic zeroed a full weekly limit mid-window, same resets_at. Without the
		// row no later reading rises past 100 and the new usage goes unattributed.
		expect(shouldRecordPoint({ pct: 100 }, 28)).toBeTruthy()
		expect(shouldRecordPoint(prev, 31)).toBeFalsy()
	})
})

describe(frozenSplit, () => {
	it('records each group against the slice it held, watch-only usage off the top', () => {
		// 60% closed: watch took 20, so a's half slice is of the 80 left; ungrouped holds no slice.
		const split = new Map([
			['a', { exactPct: 30 }],
			['w', { exactPct: 20 }],
			[null, { exactPct: 10 }],
		])
		expect(frozenSplit(split, new Map([['a', 0.5]]), new Set(['w']))).toStrictEqual([
			{ budgetPct: 75, exactPct: 30, groupId: 'a' },
			{ budgetPct: 20, exactPct: 20, groupId: 'w' },
			{ budgetPct: 10, exactPct: 10, groupId: null },
		])
	})
})

describe(groupBudgetPct, () => {
	it('reads a group at its own slice of the account as 100%', () => {
		expect(groupBudgetPct({ exactPct: 25 }, 1 / 2)).toBe(50)
		expect(groupBudgetPct({ exactPct: 50 }, 1 / 2)).toBe(100)
		expect(groupBudgetPct({ exactPct: 25 }, 1 / 4)).toBe(100)
	})

	it("stays uncapped past 100%, where a group is eating another's slice", () => {
		expect(groupBudgetPct({ exactPct: 80 }, 1 / 2)).toBe(160)
	})

	it('rounds once, after scaling, to a tenth of a point', () => {
		// Rounding exactPct first would give 1 * 10 = 10, not 5.
		expect(groupBudgetPct({ exactPct: 0.5 }, 1 / 10)).toBe(5)
		expect(groupBudgetPct({ exactPct: 12.34 }, 1)).toBe(12.3)
	})

	it('takes watch-only usage off the top before slicing', () => {
		// Watch spent 10%, two equal groups split the 90% left: 45 each.
		expect(groupBudgetPct({ exactPct: 45 }, 1 / 2, 10)).toBe(100)
		expect(groupBudgetPct({ exactPct: 18 }, 1 / 2, 10)).toBe(40)
	})

	it('treats a group with no share as zero rather than throwing', () => {
		expect(groupBudgetPct(undefined, 1 / 3)).toBe(0)
	})
})

describe(sliceLeftPct, () => {
	it('takes watch-only usage off the top of the slice', () => {
		expect(sliceLeftPct(1 / 2, 0)).toBe(50)
		expect(sliceLeftPct(1 / 2, 10)).toBe(45)
		expect(sliceLeftPct(1 / 3, 10)).toBe(30)
		expect(sliceLeftPct(1 / 2, 120)).toBe(0)
	})
})
describe(slottedGroups, () => {
	it('slices only groups with a live device on the account', () => {
		const groupRows = [
			{ id: 'laptops', slicePct: 40, watchOnly: false },
			{ id: 'server', slicePct: 40, watchOnly: false },
			{ id: 'watch', slicePct: 100, watchOnly: true },
		]
		const onAccount = [
			{ groupId: 'laptops', revoked: false },
			{ groupId: 'laptops', revoked: false },
			{ groupId: 'server', revoked: true },
			{ groupId: 'watch', revoked: false },
			{ groupId: null, revoked: false },
		]
		expect(slottedGroups(onAccount, groupRows)).toStrictEqual(new Map([['laptops', 0.4]]))
	})

	it('gives each group its own percent, whatever the others add up to', () => {
		const groupRows = [
			{ id: 'main', slicePct: 60, watchOnly: false },
			{ id: 'a', slicePct: 30, watchOnly: false },
			{ id: 'b', slicePct: 30, watchOnly: false },
		]
		const onAccount = groupRows.map(g => ({ groupId: g.id, revoked: false }))
		expect(slottedGroups(onAccount, groupRows)).toStrictEqual(
			new Map([
				['main', 0.6],
				['a', 0.3],
				['b', 0.3],
			]),
		)
	})
})

describe(withAccountIds, () => {
	const at = (min: number) => new Date(START.getTime() + min * 60_000)

	it('puts a device on every account of its latest round, not only the bound one', () => {
		const [laptop] = withAccountIds(
			[{ claudeAccountId: 'cc', id: 'laptop' }],
			[
				{ claudeAccountId: 'cc', deviceId: 'laptop', seenAt: at(60) },
				{ claudeAccountId: 'pi', deviceId: 'laptop', seenAt: at(60) },
				{ claudeAccountId: 'old', deviceId: 'laptop', seenAt: at(30) },
			],
		)
		expect(laptop.accountIds).toStrictEqual(['cc', 'pi'])
	})

	it('keeps an unreported device on its bound account, including the unidentified bucket', () => {
		const rows = withAccountIds(
			[
				{ claudeAccountId: null, id: 'fresh' },
				{ claudeAccountId: 'cc', id: 'quiet' },
			],
			[{ claudeAccountId: 'pi', deviceId: 'other', seenAt: at(0) }],
		)
		expect(rows.map(r => r.accountIds)).toStrictEqual([[null], ['cc']])
		expect(deviceInAccount({ absorbsUnstamped: true, account: { id: 'cc' } }, rows[0])).toBeTruthy()
	})
})

describe(groupBlock, () => {
	const fiveReset = new Date('2026-06-18T15:00:00Z')
	const weekReset = new Date('2026-06-21T00:00:00Z')
	const fableReset = new Date('2026-06-22T00:00:00Z')
	const dash = (session: number, weekly: number, fable: number, sessionCost = 4) => ({
		fiveHourResetsAt: fiveReset,
		groups: [
			{
				groupId: 'a',
				sessionBudgetPct: session,
				sessionCostLimitUsd: 10,
				sessionCostUsd: sessionCost,
				weeklyBudgetPct: weekly,
				weeklyCostLimitUsd: null,
				weeklyCostUsd: 0,
			},
		],
		modelLimits: [
			{ groups: [{ budgetPct: fable, groupId: 'a' }], label: 'Fable', resetsAt: fableReset, window: '7d' },
		],
		sevenDayResetsAt: weekReset,
	})
	const both = { blockOnSessionLimit: true, blockOnWeeklyLimit: true }

	it('blocks on a per-model limit under the switch of its window', () => {
		expect(groupBlock(dash(10, 10, 104), 'a', both)).toStrictEqual({
			costLimitUsd: null,
			model: 'Fable',
			pct: 104,
			resetsAt: fableReset,
			window: 'weekly',
		})
		expect(groupBlock(dash(10, 10, 104), 'a', { ...both, blockOnWeeklyLimit: false })).toBeNull()
	})

	it('reports the limit that resets last when several are over', () => {
		// 5h resets first; naming it would promise prompts back while weekly still blocks.
		expect(groupBlock(dash(120, 100, 0), 'a', both)).toMatchObject({ resetsAt: weekReset, window: 'weekly' })
		expect(groupBlock(dash(120, 100, 0), 'a', { ...both, blockOnWeeklyLimit: false })).toMatchObject({
			window: 'session',
		})
	})

	it('leaves a group under every slice alone', () => {
		expect(groupBlock(dash(99, 99, 99), 'a', both)).toBeNull()
	})

	it('blocks on a dollar cap under the switch of its window', () => {
		const spent = dash(10, 10, 0, 12)
		expect(groupBlock(spent, 'a', both)).toStrictEqual({
			costLimitUsd: 10,
			model: null,
			pct: 120,
			resetsAt: fiveReset,
			window: 'session',
		})
		expect(groupBlock(spent, 'a', { ...both, blockOnSessionLimit: false })).toBeNull()
	})
})

describe(rollingCostBlock, () => {
	const now = new Date('2026-06-18T12:00:00Z')
	const both = { blockOnSessionLimit: true, blockOnWeeklyLimit: true }
	const ids = new Set(['grok-1', 'grok-2'])
	// One million output tokens of a model at the Sonnet tier: $15.
	const reply = (hoursAgo: number, claudeAccountId = 'grok-1', groupId = 'a') => ({
		cacheCreationTokens: 0,
		cacheReadTokens: 0,
		claudeAccountId,
		groupId,
		inputTokens: 0,
		model: 'claude-sonnet-4-5',
		outputTokens: 1_000_000,
		ts: new Date(now.getTime() - hoursAgo * 3_600_000),
	})
	const group = { id: 'a', sessionCostLimitUsd: 40, weeklyCostLimitUsd: null }

	it('blocks a group over its cap on the accounts asked about, until enough spend leaves the window', () => {
		const events = [reply(4), reply(3, 'grok-2'), reply(1), reply(2, 'claude-1'), reply(1, 'grok-1', 'b')]
		expect(rollingCostBlock(events, ids, group, both, now)).toStrictEqual({
			costLimitUsd: 40,
			model: null,
			pct: 112.5,
			// $45 spent: the reply of four hours ago leaving takes it to $30.
			resetsAt: new Date('2026-06-18T13:00:00Z'),
			window: 'session',
		})
	})

	it('lets through a group under its cap, with no cap, or with the window switched off', () => {
		const events = [reply(4), reply(3), reply(1)]
		expect(rollingCostBlock(events.slice(1), ids, group, both, now)).toBeNull()
		expect(rollingCostBlock([reply(6), ...events.slice(1)], ids, group, both, now)).toBeNull()
		expect(rollingCostBlock(events, ids, { ...group, sessionCostLimitUsd: null }, both, now)).toBeNull()
		expect(rollingCostBlock(events, ids, group, { ...both, blockOnSessionLimit: false }, now)).toBeNull()
	})

	it('reads the weekly cap over seven days and reports the block that lasts longer', () => {
		const events = [reply(100), reply(4), reply(3), reply(1)]
		const block = rollingCostBlock(events, ids, { ...group, weeklyCostLimitUsd: 50 }, both, now)
		expect(block).toMatchObject({ costLimitUsd: 50, pct: 120, window: 'weekly' })
		expect(block?.resetsAt).toStrictEqual(new Date(now.getTime() + 68 * 3_600_000))
	})
})

describe(stackForBlock, () => {
	const now = new Date('2026-06-18T12:00:00Z')
	const weekReset = new Date('2026-06-21T00:00:00Z')
	const group = (groupId: string, weekly: number, cost: number, slicePct: number | null, watchOnly = false) => ({
		groupId,
		name: groupId,
		sessionAccountPct: 0,
		sessionBudgetPct: 0,
		sessionCostLimitUsd: null,
		sessionCostUsd: 0,
		slicePct,
		watchOnly,
		weeklyAccountPct: weekly,
		weeklyBudgetPct: 0,
		weeklyCostLimitUsd: 50,
		weeklyCostUsd: cost,
	})
	const account = (accountId: string, groups: ReturnType<typeof group>[]) => ({
		accountId,
		connected: true,
		fiveHourResetsAt: null,
		groups,
		modelLimits: [],
		reportedAt: now,
		sevenDayResetsAt: weekReset,
	})

	it('reads a group against its percent of the whole pool and its dollars summed over it', () => {
		const pool = stackForBlock(
			[account('one', [group('a', 12, 20, 10)]), account('two', [group('a', 6, 35, 10)]), account('other', [])],
			new Set(['one', 'two']),
		)
		if (!pool) {
			throw new Error('the pool reported')
		}
		expect(pool.groups).toMatchObject([{ groupId: 'a', weeklyBudgetPct: 90, weeklyCostUsd: 55 }])
		expect(groupBlock(pool, 'a', { blockOnSessionLimit: false, blockOnWeeklyLimit: true })).toMatchObject({
			costLimitUsd: 50,
			pct: 110,
			window: 'weekly',
		})
	})

	it('takes what watch-only groups spent off the top of the pool', () => {
		const pool = stackForBlock(
			[account('one', [group('a', 10, 0, 10), group('w', 100, 0, null, true)]), account('two', [])],
			new Set(['one', 'two']),
		)
		// Two accounts hold 200 points; the watch group spent 100, so a 10% slice is 10 of the 100 left.
		expect(pool?.groups.find(g => g.groupId === 'a')?.weeklyBudgetPct).toBe(100)
	})

	it('reads the asking group against its set slice when no device of it shows on the pool', () => {
		const dashboards = [account('one', [group('a', 30, 0, null)]), account('two', [])]
		const ids = new Set(['one', 'two'])
		// 30 points of 200 is 15% of the pool: under 100 as a plain share, 150% of a 10% slice.
		expect(stackForBlock(dashboards, ids)?.groups[0].weeklyBudgetPct).toBe(15)
		expect(stackForBlock(dashboards, ids, { groupId: 'a', slicePct: 10 })?.groups[0].weeklyBudgetPct).toBe(150)
		expect(stackForBlock(dashboards, ids, { groupId: 'b', slicePct: 10 })?.groups[0].weeklyBudgetPct).toBe(15)
		expect(stackForBlock(dashboards, ids, { groupId: 'a', slicePct: null })?.groups[0].weeklyBudgetPct).toBe(15)
	})

	it('is null for a pool no account of which reported', () => {
		expect(stackForBlock([account('other', [])], new Set(['one']))).toBeNull()
	})
})

describe(guardSwitches, () => {
	const off = { blockOnSessionLimit: false, blockOnWeeklyLimit: false, watchOnly: false }
	const both = { blockOnSessionLimit: true, blockOnWeeklyLimit: true }

	it('turns both windows on for an enforced account, whatever the device and group say', () => {
		expect(guardSwitches(true, false, off)).toStrictEqual(both)
		expect(guardSwitches(true, false)).toStrictEqual(both)
	})

	it('leaves a watch-only group on an enforced account to its device toggle', () => {
		const watch = { ...off, watchOnly: true }
		expect(guardSwitches(true, false, watch)).toBeNull()
		expect(guardSwitches(true, true, watch)).toBe(watch)
	})

	it("otherwise lets the device toggle gate its group's switches", () => {
		expect(guardSwitches(false, false, { ...both, watchOnly: false })).toBeNull()
		expect(guardSwitches(false, true, off)).toBe(off)
		expect(guardSwitches(false, true)).toBeNull()
	})
})

describe(enforceGroups, () => {
	it('takes heavy groups back to equal blocking slices and leaves a watch-only one out', () => {
		const stored = [
			{ blockOnSessionLimit: false, blockOnWeeklyLimit: false, id: 'heavy', slicePct: 90, watchOnly: false },
			{ blockOnSessionLimit: false, blockOnWeeklyLimit: true, id: 'light', slicePct: 10, watchOnly: false },
			{ blockOnSessionLimit: false, blockOnWeeklyLimit: false, id: 'watch', slicePct: 100, watchOnly: true },
		]
		const onAccount = [
			{ groupId: 'heavy', revoked: false },
			{ groupId: 'light', revoked: false },
			{ groupId: 'watch', revoked: false },
		]
		const enforced = enforceGroups(stored)
		expect(slottedGroups(onAccount, enforced)).toStrictEqual(
			new Map([
				['heavy', 0.5],
				['light', 0.5],
			]),
		)
		expect(
			enforced.filter(g => !g.watchOnly).every(g => g.blockOnSessionLimit && g.blockOnWeeklyLimit),
		).toBeTruthy()
		expect(enforced[2]).toBe(stored[2])
		expect(stored[0]?.slicePct).toBe(90)
	})
})
