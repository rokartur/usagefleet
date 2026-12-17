import { randomUUID } from 'node:crypto'
import { resolveClockOffset } from '@usagefleet/shared/usage/clock'
import { POOL_UUID_PREFIX } from '@usagefleet/shared/usage/fold'
import { type } from 'arktype'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db'
import { claudeAccounts, devices, usageEvents } from '../../db/schema'
import { collectorDomain, visibleAccount } from '../../lib/collector-domain'
import { authenticateDevice } from '../../lib/device-auth'
import { deviceWithinLimit, overDeviceLimit } from '../../lib/device-limit'
import { readJsonCapped, reserveRows, rowsExhausted, tooMany } from '../../lib/rate-limit'

const MAX_BODY = 8 * 1024 * 1024 // 8 MB (1000 records * generous per-record)

// Identifiers and labels are free-form text from the collector, so every one of
// them needs an explicit ceiling: MAX_BODY alone allows 1000 records whose
// strings soak up the whole 8 MB and land in the database verbatim.
const ID = 200
const LABEL = 512

// One reply cannot hold more than its model's context: about a million tokens today. The ceiling
// is ten times that, not the int4 column's two billion, because a log line is text any program on
// the machine can write, and one line at the column's width would weigh as much in a group's cost
// limits as hundreds of real replies. Summing is not the constraint: `sum()` widens to bigint, and
// `ROW_TOTAL` in lib/data.ts casts its first operand (keep that cast: rows that predate this
// ceiling are still out there). The collector skips a record past it (`fitRecord()`).
const TOKENS = `0 <= number.integer <= 10000000 = 0` as const
// Same bound without the `= 0` default: for the cache-TTL breakdown, absent
// means "unknown, price as 5m", not zero.
const TOKENS_OPT = `0 <= number.integer <= 10000000 | null` as const

// Rows one device may store in a day. A token can post 240 batches of 1000 a minute, and every
// row is kept and folded on each dashboard read; the heaviest real user stores about 4k a day
// over all devices. Counted on rows stored, so a first run's discarded history spends none.
const ROWS_PER_DAY = 200_000
// Tokens one device may book in a day, over all four counts. The row budget alone leaves room for
// two hundred thousand rows at the per-record ceiling, and a row's tokens are what weigh in its
// group's share and cost limits. The 4k rows a day of the heaviest real user, each a full context
// window, would be four billion.
const TOKENS_PER_DAY = 50_000_000_000

interface Counts {
	inputTokens: number
	outputTokens: number
	cacheCreationTokens: number
	cacheReadTokens: number
}
const sumOf = (rows: Counts[]) =>
	rows.reduce((total, r) => total + r.inputTokens + r.outputTokens + r.cacheCreationTokens + r.cacheReadTokens, 0)

const RecordSchema = type({
	uuid: `1 <= string <= ${ID}`,
	'messageId?': `string <= ${ID} | null`,
	'requestId?': `string <= ${ID} | null`,
	'model?': `string <= ${ID} | null`,
	'sessionId?': `string <= ${ID} | null`,
	timestamp: type(`string <= 64`).and('string.date'),
	'gitBranch?': `string <= ${LABEL} | null`,
	'version?': `string <= ${ID} | null`,
	inputTokens: TOKENS,
	outputTokens: TOKENS,
	cacheCreationTokens: TOKENS,
	// Per-TTL split of cacheCreationTokens (5m vs 1h writes price differently).
	// Omitted by collectors/logs that predate the breakdown.
	'cacheCreation5m?': TOKENS_OPT,
	'cacheCreation1h?': TOKENS_OPT,
	cacheReadTokens: TOKENS,
	'serviceTier?': `string <= ${ID} | null`,
	// Which app produced the record. Older collectors omit it → 'cli'.
	'source?': "'cli' | 'desktop' | 'pi' | 'jcode' | 'pj' | 'agent' | null",
})

const BatchSchema = type({
	// Stamped by the collector as it uploads: the only read we get on the device's
	// clock, and every event timestamp in the batch comes off that same clock.
	'sentAt?': type(`string <= 64`).and('string.date'),
	'os?': "'mac' | 'linux' | 'windows' | 'other'",
	'hostname?': `string <= ${LABEL}`,
	'collectorVersion?': `string <= ${ID}`,
	// accountUuid from ~/.claude.json as the batch left the machine, so a switch
	// between Claude accounts lands on the right side of the line. Same bound as
	// the limits endpoint's extId.
	'accountExtId?': '0 < string <= 100',
	records: RecordSchema.array().atMostLength(1000),
})

export async function POST(req: Request) {
	// Taken before auth and before the body is read: anything after this point is
	// our own latency, and booking it as the device's drift would push every
	// correction one-directionally (a 8 MB backfill chunk on a slow uplink is
	// seconds, not the sub-second the minimum filter is meant to absorb).
	const receivedAt = Date.now()
	const auth = await authenticateDevice(req, 'ingest', 240) // 240 req/min/device
	if ('response' in auth) {
		return auth.response
	}
	const { device } = auth
	if (!(await deviceWithinLimit(device))) {
		return overDeviceLimit(device.id)
	}

	const rowsKey = `rows:${device.id}`
	if (rowsExhausted(rowsKey, ROWS_PER_DAY)) {
		return tooMany(600)
	}

	const body = await readJsonCapped(req, MAX_BODY, BatchSchema, device.id)
	if (!body.ok) {
		return body.response
	}
	const batch = body.value

	// Align the batch onto our clock before any decision that reads a timestamp:
	// which window a row lands in, whether it predates the token, and above all
	// which interval's rise it explains in the group split (lib/usage/clock.ts).
	const clock = resolveClockOffset({
		receivedAt,
		sentAt: batch.sentAt,
		stored: { at: device.clockOffsetAt, ms: device.clockOffsetMs },
	})
	const shifted = (r: { timestamp: string }) => new Date(r.timestamp).getTime() + (clock?.ms ?? 0)
	const tsOf = (r: { timestamp: string }) => Math.min(shifted(r), receivedAt)

	// A collector tails the machine's whole JSONL history on its first cycle, so a
	// new device would otherwise backdate the dashboard with months of usage that
	// predate the token. Counting starts when the token was issued.
	//
	// The pool's prefix is the server's own: a collector row under it would take the uuid first and
	// the pool's booking of that reply would then be dropped as a duplicate.
	const records = batch.records.filter(
		r => tsOf(r) >= device.createdAt.getTime() && !r.uuid.startsWith(POOL_UUID_PREFIX),
	)

	// Counted over the whole batch, not the surviving rows: a badly skewed device
	// is exactly the one whose rows also fail the filter above, and it is the case
	// this diagnostic exists to surface.
	const clamped = batch.records.filter(r => shifted(r) > receivedAt).length

	let accepted = 0
	if (records.length > 0) {
		const restricted = collectorDomain()
		const claudeAccountId = await batchAccount(device, batch.accountExtId)
		if (restricted && !claudeAccountId) {
			return Response.json({
				accepted: 0,
				duplicates: 0,
				skipped: batch.records.length,
				clamped: 0,
				clockOffsetMs: clock?.ms ?? null,
			})
		}
		const rows = records.map(r => ({
			id: randomUUID(),
			userId: device.userId,
			deviceId: device.id,
			claudeAccountId,
			groupId: device.groupId,
			uuid: r.uuid,
			messageId: r.messageId ?? null,
			requestId: r.requestId ?? null,
			model: r.model ?? null,
			sessionId: r.sessionId ?? null,
			// Clamped, not dropped: the daily aggregates have no upper bound, so one
			// fast clock would inflate month and all-time spend forever. Rejecting
			// instead would be silent permanent loss — the collector commits its file
			// offsets on any 200 and never reads `skipped`. Counted so a skewed machine
			// is diagnosable rather than just quietly wrong. The clamp still runs after
			// the offset correction: it is the guard for a clock we could not measure.
			ts: new Date(tsOf(r)),
			inputTokens: r.inputTokens,
			outputTokens: r.outputTokens,
			cacheCreationTokens: r.cacheCreationTokens,
			cacheCreation5mTokens: r.cacheCreation5m ?? null,
			cacheCreation1hTokens: r.cacheCreation1h ?? null,
			cacheReadTokens: r.cacheReadTokens,
			serviceTier: r.serviceTier ?? null,
			gitBranch: r.gitBranch ?? null,
			claudeVersion: r.version ?? null,
			source: r.source ?? 'cli',
		}))
		const settle = reserveRows(rowsKey, ROWS_PER_DAY, rows.length)
		if (!settle) {
			// The collector keeps its offsets on a 429 and asks again next cycle.
			return tooMany(600)
		}
		const settleTokens = reserveRows(`tokens:${device.id}`, TOKENS_PER_DAY, sumOf(rows))
		if (!settleTokens) {
			settle(0)
			return tooMany(600)
		}
		let storedTokens = 0
		try {
			const inserted = await db
				.insert(usageEvents)
				.values(rows)
				.onConflictDoNothing({ target: [usageEvents.userId, usageEvents.uuid] })
				.returning({ uuid: usageEvents.uuid })
			accepted = inserted.length
			// A duplicate row books nothing, so it spends nothing: a collector resending a batch is ordinary.
			const stored = new Set(inserted.map(r => r.uuid))
			storedTokens = sumOf(rows.filter(r => stored.has(r.uuid)))
		} finally {
			settle(accepted)
			settleTokens(storedTokens)
		}
	}

	await db
		.update(devices)
		.set({
			// Rides along on the heartbeat update rather than costing its own write.
			// `clock` is null only when nothing was ever measured, in which case there
			// is nothing to write — resolveClockOffset already passes the stored pair
			// through when a single reading is unusable.
			...(clock && { clockOffsetAt: clock.at, clockOffsetMs: clock.ms }),
			lastSeenAt: new Date(),
			// `other` (freebsd/sunos/…) has no enum value and the column is display-only,
			// so an unlabelled box keeps what it had rather than forcing a migration.
			os: (batch.os === 'other' ? null : batch.os) ?? device.os,
			hostname: batch.hostname ?? device.hostname,
			collectorVersion: batch.collectorVersion ?? device.collectorVersion,
		})
		.where(eq(devices.id, device.id))

	return Response.json({
		accepted,
		// Stored, but with a timestamp we moved. Nothing else in the response would
		// reveal a machine whose clock is wrong, and its rows land in the live window
		// and skew that group's cost share.
		clamped,
		// Drift we corrected for, in ms, positive when the device is behind. Same
		// reason as `clamped`: makes a bad clock diagnosable with one curl.
		clockOffsetMs: clock?.ms ?? null,
		duplicates: records.length - accepted,
		// Pre-activation rows (and any under the pool's uuid prefix) are neither stored nor duplicates, so they get their
		// own count rather than inflating `duplicates` on a new device's first cycle.
		skipped: batch.records.length - records.length,
	})
}

/** The account a batch was metered on. The collector's reading wins when it names
 *  an account this user already has; otherwise (older collector, API key, or an
 *  account whose first limits post has not landed yet) the device's current one. A filtered server never guesses. */
export async function batchAccount(
	device: { userId: string; claudeAccountId: string | null },
	extId?: string,
): Promise<string | null> {
	const fallback = collectorDomain() ? null : device.claudeAccountId
	if (!extId) {
		return fallback
	}
	const [row] = await db
		.select({ id: claudeAccounts.id })
		.from(claudeAccounts)
		.where(and(eq(claudeAccounts.userId, device.userId), eq(claudeAccounts.extId, extId), visibleAccount()))
	return row?.id ?? fallback
}
