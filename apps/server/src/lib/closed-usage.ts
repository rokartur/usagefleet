import type { DailyAggRow, FoldedRecord } from '@usagefleet/shared/usage'
import type { WindowAggRow } from './data'

export const DAY_MS = 24 * 60 * 60 * 1000

/** The furthest two rows of one message lie apart. A range is folded with this much on both
 *  sides, so a message streamed across its edge is counted once, in the range its largest row is in. */
export const FOLD_REACH_MS = DAY_MS

/** Rows this fresh are read again every time, so an ordinary upload touches nothing held. */
export const SETTLED_MS = 10 * 60 * 1000

/** A user nobody asked about for this long gives the memory back. */
const IDLE_MS = 60 * 60 * 1000

/** What one user's finished past folds to. Rows are only ever added to `usage_event`, so a day or
 *  a window folded once stays right until a late row lands in it ({@link forgetClosedUsage}). */
interface ClosedUsage {
	/** UTC day -> its aggregates; an idle day is held as an empty list. */
	days: Map<string, DailyAggRow[]>
	/** Past limit windows, by the accounts and the span they were summed over. */
	spans: Map<string, { cells: Omit<WindowAggRow, 'binStart'>[]; end: number; start: number }>
	/** Folded messages since `from`, complete up to `to`. */
	recent: { byKey: Map<string, FoldedRecord>; from: number; to: number } | null
	usedAt: number
}

const users = new Map<string, ClosedUsage>()

/** Whether no ordinary upload can still change what a range ending at `end` folds to. */
export const isClosed = (end: number, now: number) => end <= now - FOLD_REACH_MS - SETTLED_MS

/** Take it once per load and write into that one object: when a late row arrives meanwhile, the
 *  user gets a new object and what the load read before the row is dropped with the old one. */
export function closedUsage(userId: string, now = Date.now()): ClosedUsage {
	for (const [id, held] of users) {
		if (now - held.usedAt > IDLE_MS) {
			users.delete(id)
		}
	}
	const held = users.get(userId) ?? { days: new Map(), recent: null, spans: new Map(), usedAt: now }
	held.usedAt = now
	users.set(userId, held)
	return held
}

/** Call after rows dated `oldest`..`newest` were stored. */
export function forgetClosedUsage(userId: string, oldest: number, newest: number, now = Date.now()) {
	const held = users.get(userId)
	if (!held || oldest > now - SETTLED_MS) {
		return
	}
	const from = oldest - FOLD_REACH_MS
	const to = newest + FOLD_REACH_MS
	const untouched = (start: number, end: number) => end <= from || start > to
	const { recent } = held
	users.set(userId, {
		days: new Map([...held.days].filter(([day]) => untouched(Date.parse(day), Date.parse(day) + DAY_MS))),
		// Read again from the late row on. Folding rows in twice is harmless, so the rest stays.
		recent: recent && {
			byKey: new Map(recent.byKey),
			from: recent.from,
			to: Math.min(recent.to, Math.max(recent.from, oldest)),
		},
		spans: new Map([...held.spans].filter(([, s]) => untouched(s.start, s.end))),
		usedAt: held.usedAt,
	})
}

/** Call after a device changed group or a group was deleted: rows without a group of their own
 *  read the device's current one (`GROUP_ID` in data.ts). */
export function forgetAllClosedUsage(userId: string) {
	users.delete(userId)
}
