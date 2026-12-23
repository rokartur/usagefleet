import { EMPTY_TOTALS } from './types'
import type { TokenCounts, TokenTotals, UsageRecord } from './types'

/** Every token the row carries, cache reads included. Takes any TokenCounts so
 *  raw records, folded rows and daily aggregates all total the same way. */
export function recordTotal(t: TokenCounts): number {
	return t.inputTokens + t.outputTokens + t.cacheCreationTokens + t.cacheReadTokens
}

/** The `uuid` prefix of a row the pool booked itself from the upstream reply. Ingest refuses it
 *  from a collector, so a row carrying it is the server's own reading. */
export const POOL_UUID_PREFIX = 'pool:'

function bookedByPool(e: UsageRecord): boolean {
	return e.uuid.startsWith(POOL_UUID_PREFIX)
}

/** One row per logical message. Only the fold sets `startedAt` on every row, so code that sums
 *  asks for this type and a raw row does not compile. */
export type FoldedRecord = UsageRecord & { startedAt: Date }

/** Whether `e` replaces `prev` as its logical message's row. */
function outranks(e: UsageRecord, prev: UsageRecord): boolean {
	const pooled = bookedByPool(e)
	return pooled === bookedByPool(prev) ? recordTotal(e) > recordTotal(prev) : pooled
}

/**
 * Collapse streamed segments to one representative per logical message.
 *
 * Claude Code writes a single `message.id` across MANY JSONL lines (one per
 * streamed content segment), each with its own `uuid` and a (growing) usage
 * object. Summing every line double-counts massively. We key by
 * (messageId, requestId) and keep the row with the largest token total — the
 * terminal/most-complete segment. Lines without a messageId fall back to their
 * unique uuid (already 1:1).
 *
 * A row the pool booked wins its key whatever the totals: a pool client also
 * holds a device token, and could otherwise post a larger row under a cheap
 * model for the same message and take its real cost out of its group's share.
 *
 * The kept row's `ts` is therefore the response's end. The first segment's time
 * survives as `startedAt`, so the split can place a long response where it
 * started (see `anchorTs`). Idempotent: refolding SQL-folded rows keeps the
 * earlier of the two starts.
 */
export function foldEvents(events: UsageRecord[]): FoldedRecord[] {
	const byKey = new Map<string, FoldedRecord>()
	foldInto(byKey, events)
	return [...byKey.values()]
}

/** {@link foldEvents} into rows folded before. Folding the same rows in again changes nothing. */
export function foldInto(byKey: Map<string, FoldedRecord>, events: UsageRecord[]) {
	const startOf = (e: UsageRecord) => (e.startedAt ?? e.ts).getTime()
	for (const e of events) {
		const key = e.messageId ? `m:${e.messageId}::${e.requestId ?? ''}` : `u:${e.uuid}`
		const prev = byKey.get(key)
		const best = !prev || outranks(e, prev) ? e : prev
		const startedAt = new Date(prev ? Math.min(startOf(prev), startOf(e)) : startOf(e))
		byKey.set(key, { ...best, startedAt })
	}
}

/** Sum anything carrying the four token counts — folded records or pre-bucketed
 *  daily aggregates — WITHOUT folding. Callers filter first, and pass already-
 *  folded input: which rows belong in a total is their question, not this one's. */
export function sumTokens(rows: readonly TokenCounts[]): TokenTotals {
	const t = { ...EMPTY_TOTALS }
	for (const r of rows) {
		t.inputTokens += r.inputTokens
		t.outputTokens += r.outputTokens
		t.cacheCreationTokens += r.cacheCreationTokens
		t.cacheReadTokens += r.cacheReadTokens
	}
	t.totalTokens = t.inputTokens + t.outputTokens + t.cacheCreationTokens + t.cacheReadTokens
	return t
}

/** "Billable" tokens = input + output + cache_creation (EXCLUDES cache_read,
 *  which is replayed context and ~97% of raw totals — see usage.test.ts).
 *  Display metric only; group splits weigh by estimated cost (pricing.ts). */
export function billableTokens(t: TokenCounts): number {
	return t.inputTokens + t.outputTokens + t.cacheCreationTokens
}
