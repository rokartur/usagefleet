import { type } from 'arktype'

/** The limit windows of a pool account as last reported. */
interface PoolWindows {
	fiveHourPct: number | null
	sevenDayPct: number | null
	fiveHourResetsAt: Date | null
	sevenDayResetsAt: Date | null
}

const livePct = (pct: number | null, resetsAt: Date | null, now: Date) =>
	resetsAt !== null && resetsAt <= now ? 0 : (pct ?? 0)

/** The fuller of an account's two windows in percent; a window past its reset counts as empty. */
export function poolLoad(account: PoolWindows, now: Date): number {
	return Math.max(
		livePct(account.fiveHourPct, account.fiveHourResetsAt, now),
		livePct(account.sevenDayPct, account.sevenDayResetsAt, now),
	)
}

/**
 * The accounts a request may run on, best first: the session's own account while it has
 * room, because its prompt cache lives there, then the emptiest.
 */
export function poolOrder<A extends PoolWindows & { id: string }>(
	accounts: A[],
	sessionAccountId: string | undefined,
	now: Date,
): A[] {
	return accounts
		.filter(a => poolLoad(a, now) < 100)
		.toSorted(
			(a, b) =>
				Number(b.id === sessionAccountId) - Number(a.id === sessionAccountId) ||
				poolLoad(a, now) - poolLoad(b, now),
		)
}

/** Each window's use summed over the pool, in percent of ONE account: two accounts at 50% and 30% read 80 of 200. */
export function poolUsed(accounts: PoolWindows[], now: Date) {
	let fiveHourPct = 0
	let sevenDayPct = 0
	for (const a of accounts) {
		fiveHourPct += livePct(a.fiveHourPct, a.fiveHourResetsAt, now)
		sevenDayPct += livePct(a.sevenDayPct, a.sevenDayResetsAt, now)
	}
	return { fiveHourPct, sevenDayPct }
}

/**
 * The pool's windows as the headers of one subscription's reply: utilization is the share of
 * the whole pool, so two accounts at 50% and 30% read 0.4, and the reset is the first
 * account's to free up. A client multiplies by the account count to read 80 of 200.
 */
export function poolHeaders(accounts: PoolWindows[], now: Date) {
	const used = poolUsed(accounts, now)
	const headers: Record<string, string> = { 'x-usagefleet-pool-accounts': String(accounts.length) }
	const windows = [
		['5h', used.fiveHourPct, accounts.map(a => (a.fiveHourPct === null ? null : a.fiveHourResetsAt))],
		['7d', used.sevenDayPct, accounts.map(a => (a.sevenDayPct === null ? null : a.sevenDayResetsAt))],
	] as const
	for (const [key, pct, resets] of windows) {
		const upcoming = resets.flatMap(reset => (reset !== null && reset > now ? [reset.getTime()] : []))
		if (upcoming.length === 0) {
			continue
		}
		headers[`anthropic-ratelimit-unified-${key}-utilization`] = String(pct / 100 / accounts.length)
		headers[`anthropic-ratelimit-unified-${key}-reset`] = String(Math.round(Math.min(...upcoming) / 1000))
	}
	return headers
}

const headerNumber = (headers: Headers, name: string) => {
	const raw = headers.get(name)
	// Number('') is 0, which would read as a real reset or utilization.
	if (!raw) {
		return null
	}
	const value = Number(raw)
	return Number.isFinite(value) ? value : null
}

/**
 * The windows a subscription's Messages reply reports, shaped like a collector's limits
 * report. Utilization is a 0-1 fraction, the reset unix seconds.
 */
export function headerReading(headers: Headers) {
	const window = (key: '5h' | '7d') => {
		const used = headerNumber(headers, `anthropic-ratelimit-unified-${key}-utilization`)
		const reset = headerNumber(headers, `anthropic-ratelimit-unified-${key}-reset`)
		return {
			pct: used === null ? null : Math.min(100, Math.max(0, Math.round(used * 1000) / 10)),
			resetsAt: reset === null ? null : new Date(reset * 1000).toISOString(),
		}
	}
	const [five, seven] = [window('5h'), window('7d')]
	return {
		fiveHourPct: five.pct,
		fiveHourResetsAt: five.resetsAt,
		sevenDayPct: seven.pct,
		sevenDayResetsAt: seven.resetsAt,
	}
}

/**
 * When an account that answered 429 may be tried again, in unix ms: the window's reset
 * when Anthropic says the subscription is out, else `retry-after`, else a minute.
 */
export function limitedUntil(headers: Headers, now: number): number {
	const reset = headerNumber(headers, 'anthropic-ratelimit-unified-reset')
	if (headers.get('anthropic-ratelimit-unified-status') === 'rejected' && reset !== null) {
		return reset * 1000
	}
	return now + (headerNumber(headers, 'retry-after') ?? 60) * 1000
}

const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."

/** Anthropic serves a subscription token only to a request whose system prompt opens with this block. */
export function withIdentity<B extends { system?: string | object[] }>(body: B) {
	const system = typeof body.system === 'string' ? [{ text: body.system, type: 'text' }] : (body.system ?? [])
	return { ...body, system: [{ text: CLAUDE_CODE_IDENTITY, type: 'text' }, ...system] }
}

// Same bound as ingest: the usage_event columns are int4.
const TOKENS = '0 <= number.integer <= 500000000'

const usageShape = type({
	'input_tokens?': TOKENS,
	'output_tokens?': TOKENS,
	'cache_creation_input_tokens?': TOKENS,
	'cache_read_input_tokens?': TOKENS,
	'cache_creation?': {
		'ephemeral_5m_input_tokens?': TOKENS,
		'ephemeral_1h_input_tokens?': TOKENS,
	},
	'service_tier?': 'string <= 200',
})

const message = type({ id: '0 < string <= 200', model: 'string <= 200', usage: usageShape })

const usageEvent = type({ type: "'message_start'", message }).or({ type: "'message_delta'", usage: usageShape })

const usageColumns = (id: string, model: string, usage: typeof usageShape.infer) => ({
	cacheCreation1hTokens: usage.cache_creation?.ephemeral_1h_input_tokens ?? null,
	cacheCreation5mTokens: usage.cache_creation?.ephemeral_5m_input_tokens ?? null,
	cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
	cacheReadTokens: usage.cache_read_input_tokens ?? 0,
	inputTokens: usage.input_tokens ?? 0,
	messageId: id,
	model,
	outputTokens: usage.output_tokens ?? 0,
	serviceTier: usage.service_tier ?? null,
})

/** What a Messages reply that was not streamed cost, as `usage_event` columns; null when the body is no message. */
export function messageUsage(body: unknown) {
	const parsed = message(body)
	return parsed instanceof type.errors ? null : usageColumns(parsed.id, parsed.model, parsed.usage)
}

/**
 * Reads what one streamed Messages reply cost while its body passes through. `message_start`
 * carries the input side, each `message_delta` the output total so far.
 */
export function createUsageReader() {
	const decoder = new TextDecoder()
	let partialLine = ''
	let started: { id: string; model: string } | null = null
	let usage: typeof usageShape.infer = {}

	const readLine = (line: string) => {
		// Thousands of text deltas pass per reply; only the two usage events are parsed.
		if (!line.startsWith('data:') || !line.includes('"usage"')) {
			return
		}
		let json: unknown
		try {
			json = JSON.parse(line.slice(5))
		} catch {
			return // a text delta that happened to contain "usage" and got cut by the client
		}
		const event = usageEvent(json)
		if (event instanceof type.errors) {
			return
		}
		if (event.type === 'message_start') {
			started = { id: event.message.id, model: event.message.model }
			usage = event.message.usage
		} else {
			usage = { ...usage, ...event.usage }
		}
	}

	return {
		push(chunk: Uint8Array) {
			const lines = (partialLine + decoder.decode(chunk, { stream: true })).split('\n')
			partialLine = lines.pop() ?? ''
			for (const line of lines) {
				readLine(line)
			}
		},
		/** The reply's usage as `usage_event` columns, or null when no `message_start` arrived. */
		result() {
			return started && usageColumns(started.id, started.model, usage)
		},
	}
}
