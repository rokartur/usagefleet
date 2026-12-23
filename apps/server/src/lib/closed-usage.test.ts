import { beforeEach, describe, expect, it } from 'vitest'
import { closedUsage, DAY_MS, forgetAllClosedUsage, forgetClosedUsage, isClosed } from './closed-usage'

const HOUR = 60 * 60 * 1000
const NOW = Date.parse('2026-06-18T12:00:00Z')
const USER = 'u1'

const span = (start: string) => ({ cells: [], end: Date.parse(start) + 5 * HOUR, start: Date.parse(start) })

function hold() {
	const held = closedUsage(USER, NOW)
	for (const day of ['2026-06-08', '2026-06-09', '2026-06-10', '2026-06-11', '2026-06-12']) {
		held.days.set(day, [])
	}
	held.spans.set('early', span('2026-06-08T10:00:00Z'))
	held.spans.set('hit', span('2026-06-10T10:00:00Z'))
	held.recent = { byKey: new Map(), from: NOW - 8 * DAY_MS, to: NOW - 10 * 60_000 }
	return held
}

describe(forgetClosedUsage, () => {
	beforeEach(() => forgetAllClosedUsage(USER))

	it('keeps everything held when an ordinary upload lands', () => {
		const held = hold()
		forgetClosedUsage(USER, NOW - 60_000, NOW, NOW)
		expect(closedUsage(USER, NOW)).toBe(held)
	})

	it('drops the day and the window a late row lands in, and their neighbours a message may straddle', () => {
		hold()
		const late = Date.parse('2026-06-10T12:00:00Z')
		forgetClosedUsage(USER, late, late, NOW)
		const held = closedUsage(USER, NOW)
		expect([...held.days.keys()]).toStrictEqual(['2026-06-08', '2026-06-12'])
		expect([...held.spans.keys()]).toStrictEqual(['early'])
		expect(held.recent?.to).toBe(NOW - 8 * DAY_MS)
	})

	it('reads the live messages again only from the late row on', () => {
		hold()
		const late = NOW - 3 * HOUR
		forgetClosedUsage(USER, late, NOW, NOW)
		expect(closedUsage(USER, NOW).recent?.to).toBe(late)
	})

	it('drops what a load started before the late row writes after it', () => {
		const loading = hold()
		const late = Date.parse('2026-06-10T12:00:00Z')
		forgetClosedUsage(USER, late, late, NOW)
		loading.days.set('2026-06-10', [])
		expect(closedUsage(USER, NOW).days.has('2026-06-10')).toBeFalsy()
	})
})

describe(closedUsage, () => {
	beforeEach(() => forgetAllClosedUsage(USER))

	it('gives the memory of an idle user back', () => {
		const held = hold()
		closedUsage('other', NOW + 2 * HOUR)
		expect(closedUsage(USER, NOW + 2 * HOUR)).not.toBe(held)
	})
})

describe(isClosed, () => {
	// A row at the settled edge can still replace a message one fold reach back.
	it('waits until no unsettled row can reach the range', () => {
		expect(isClosed(NOW - DAY_MS, NOW)).toBeFalsy()
		expect(isClosed(NOW - DAY_MS - 10 * 60_000, NOW)).toBeTruthy()
	})
})
