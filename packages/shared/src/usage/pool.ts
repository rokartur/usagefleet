import { type } from 'arktype'
import { roundTenth } from '../format'

export type PoolProvider = 'claude' | 'codex' | 'grok'

/** Brand names, the same in every locale. */
export const PROVIDER_NAMES: Record<PoolProvider, string> = { claude: 'Claude', codex: 'ChatGPT', grok: 'Grok' }

/** An account's name for a card or a switcher: a pooled ChatGPT or Grok account says which it is. */
export function accountLabel(account: { email: string | null; orgName: string | null; provider: PoolProvider }) {
	const name = account.email ?? account.orgName
	return name && account.provider !== 'claude' ? `${PROVIDER_NAMES[account.provider]} · ${name}` : name
}

/** The provider whose accounts serve a model id; null for a model none of them serves. */
export function providerFor(model: string): PoolProvider | null {
	const m = model.toLowerCase()
	if (m.startsWith('claude')) {
		return 'claude'
	}
	if (m.startsWith('grok')) {
		return 'grok'
	}
	if (m.startsWith('gpt') || m.startsWith('codex') || /^o\d/.test(m)) {
		return 'codex'
	}
	return null
}

/** The limit windows of a pool account as last reported. */
interface PoolWindows {
	fiveHourPct: number | null
	sevenDayPct: number | null
	fiveHourResetsAt: Date | null
	sevenDayResetsAt: Date | null
}

const livePct = (pct: number | null, resetsAt: Date | null, now: Date) =>
	resetsAt !== null && resetsAt <= now ? 0 : (pct ?? 0)

const fullUntilReset = (pct: number | null, resetsAt: Date | null, now: Date) =>
	resetsAt !== null && livePct(pct, resetsAt, now) >= 100

/** The fuller of an account's two windows in percent; a window past its reset counts as empty. */
export function poolLoad(account: PoolWindows, now: Date): number {
	return Math.max(
		livePct(account.fiveHourPct, account.fiveHourResetsAt, now),
		livePct(account.sevenDayPct, account.sevenDayResetsAt, now),
	)
}

/**
 * Manual mode preserves the provider's saved order. Automatic mode prefers the session's
 * prompt cache, then the emptiest account. A full window without a reset stays last in
 * either mode so a future reply can still correct the reading.
 */
export function poolOrder<A extends PoolWindows & { id: string }>(
	accounts: A[],
	sessionAccountId: string | undefined,
	now: Date,
	manual = false,
): A[] {
	return accounts
		.filter(
			a =>
				!fullUntilReset(a.fiveHourPct, a.fiveHourResetsAt, now) &&
				!fullUntilReset(a.sevenDayPct, a.sevenDayResetsAt, now),
		)
		.toSorted((a, b) => {
			const left = poolLoad(a, now)
			const right = poolLoad(b, now)
			const full = Number(left >= 100) - Number(right >= 100)
			if (manual || full) {
				return full
			}
			return Number(b.id === sessionAccountId) - Number(a.id === sessionAccountId) || left - right
		})
}

/**
 * A group's use of its slice of a pool of `n` accounts. `points` and `watchPoints` are in points of one
 * account, `slice` the group's fraction of the whole pool; without a slice, its plain share of the pool.
 */
export function poolBudgetPct(points: number, slice: number | undefined, watchPoints: number, n: number) {
	const share = points / n
	if (slice === undefined) {
		return roundTenth(share)
	}
	// Floor at 1% left, as groupBudgetPct: watch groups that ate the whole pool would divide by zero.
	const left = Math.max(0.01, 1 - watchPoints / (100 * n))
	return roundTenth(share / (slice * left))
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

/**
 * The asking device's group budget next to `poolHeaders`, per window the pool reports: the
 * percentages the dashboard's group table shows, so a client can show its own share, not the pool's.
 */
export function groupHeaders(
	windows: Record<string, string>,
	group: { sessionBudgetPct: number; weeklyBudgetPct: number } | undefined,
) {
	const headers: Record<string, string> = {}
	if (!group) {
		return headers
	}
	if ('anthropic-ratelimit-unified-5h-utilization' in windows) {
		headers['x-usagefleet-group-5h-pct'] = String(group.sessionBudgetPct)
	}
	if ('anthropic-ratelimit-unified-7d-utilization' in windows) {
		headers['x-usagefleet-group-7d-pct'] = String(group.weeklyBudgetPct)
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
 * The windows Anthropic's oauth/usage endpoint reports, in the shape of {@link headerReading}.
 * Utilization is in percent here (`{ five_hour: { utilization: 43, resets_at } }`), not a fraction.
 */
export function oauthUsageReading(body: unknown) {
	const root = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {}
	const window = (key: 'five_hour' | 'seven_day') => {
		const raw = root[key]
		const entry = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
		return { pct: percent(entry.utilization), resetsAt: isoOf(entry.resets_at) }
	}
	const [five, seven] = [window('five_hour'), window('seven_day')]
	return {
		fiveHourPct: five.pct,
		fiveHourResetsAt: five.resetsAt,
		sevenDayPct: seven.pct,
		sevenDayResetsAt: seven.resetsAt,
		modelLimits: oauthModelLimits(root.limits),
	}
}

/** The per-model caps in oauth/usage's `limits[]` ("Fable · 24% used"), keyed like the collector's
 *  `parseOauthUsage` in apps/cli/src/claude-limits.ts so one account reads the same from both. */
function oauthModelLimits(limits: unknown) {
	const out: { model: string; window: '5h' | '7d'; pct: number; resetsAt: string | null }[] = []
	for (const item of Array.isArray(limits) ? limits.slice(0, 16) : []) {
		const l = typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : {}
		const scope = typeof l.scope === 'object' && l.scope !== null ? (l.scope as Record<string, unknown>) : {}
		const model =
			typeof scope.model === 'object' && scope.model !== null ? (scope.model as Record<string, unknown>) : {}
		const name = [model.id, model.display_name].find((n): n is string => typeof n === 'string' && n !== '')
		const pct = percent(l.percent)
		if (name === undefined || pct === null) {
			continue
		}
		out.push({
			model: name
				.toLowerCase()
				.replaceAll(/[^a-z0-9_.-]+/g, '-')
				.slice(0, 64),
			pct,
			resetsAt: isoOf(l.resets_at),
			window: l.group === 'session' ? '5h' : '7d',
		})
	}
	return out
}

function percent(used: unknown) {
	return typeof used === 'number' && Number.isFinite(used)
		? Math.min(100, Math.max(0, Math.round(used * 10) / 10))
		: null
}

function isoOf(at: unknown) {
	const date = typeof at === 'string' ? new Date(at) : null
	return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null
}

const retryAt = (headers: Headers, now: number) => now + (headerNumber(headers, 'retry-after') ?? 60) * 1000

/**
 * When an account that answered 429 may be tried again, in unix ms: the window's reset
 * when Anthropic says the subscription is out, else `retry-after`, else a minute.
 */
export function limitedUntil(headers: Headers, now: number): number {
	const reset = headerNumber(headers, 'anthropic-ratelimit-unified-reset')
	if (headers.get('anthropic-ratelimit-unified-status') === 'rejected' && reset !== null) {
		return reset * 1000
	}
	return retryAt(headers, now)
}

const DAY_MINUTES = 24 * 60

/**
 * The windows a Codex reply's `x-codex-primary-*` / `x-codex-secondary-*` headers report, in
 * the shape of {@link headerReading}. Placed by window length, not slot: OpenAI has swapped which
 * slot holds the 5-hour window before.
 */
export function codexReading(headers: Headers, now: number) {
	const reading = {
		fiveHourPct: null as number | null,
		fiveHourResetsAt: null as string | null,
		sevenDayPct: null as number | null,
		sevenDayResetsAt: null as string | null,
	}
	for (const slot of ['primary', 'secondary']) {
		const minutes = headerNumber(headers, `x-codex-${slot}-window-minutes`)
		const used = headerNumber(headers, `x-codex-${slot}-used-percent`)
		if (minutes === null || used === null) {
			continue
		}
		const after = headerNumber(headers, `x-codex-${slot}-reset-after-seconds`)
		const resetSec =
			headerNumber(headers, `x-codex-${slot}-reset-at`) ?? (after === null ? null : now / 1000 + after)
		const pct = Math.min(100, Math.max(0, Math.round(used * 10) / 10))
		const resetsAt = resetSec === null ? null : new Date(resetSec * 1000).toISOString()
		if (minutes < DAY_MINUTES) {
			reading.fiveHourPct = pct
			reading.fiveHourResetsAt = resetsAt
		} else {
			reading.sevenDayPct = pct
			reading.sevenDayResetsAt = resetsAt
		}
	}
	return reading
}

/** When a Codex account that answered 429 may be tried again, in unix ms: the reset of its full window, else `retry-after`. */
export function codexLimitedUntil(headers: Headers, now: number): number {
	const reading = codexReading(headers, now)
	const full = [
		[reading.fiveHourPct, reading.fiveHourResetsAt],
		[reading.sevenDayPct, reading.sevenDayResetsAt],
	] as const
	const resets = full.flatMap(([pct, at]) => (pct !== null && pct >= 100 && at !== null ? [Date.parse(at)] : []))
	return resets.length > 0 ? Math.max(...resets) : retryAt(headers, now)
}

/** When a Grok account that answered 429 may be tried again: xAI reports no windows, only `retry-after`. */
export const grokLimitedUntil = retryAt

const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."

/** Anthropic serves a subscription token only to a request whose system prompt opens with this block. */
export function withIdentity<B extends { system?: string | object[] }>(body: B) {
	const system = typeof body.system === 'string' ? [{ text: body.system, type: 'text' }] : (body.system ?? [])
	return { ...body, system: [{ text: CLAUDE_CODE_IDENTITY, type: 'text' }, ...system] }
}

// Same bound as ingest: the usage_event columns are int4.
const tokenCount = type('0 <= number.integer <= 500000000')
const count = (value: unknown) => (tokenCount.allows(value) ? value : null)
const tier = type('string <= 200')
const usageShape = type('Record<string, unknown>')
const message = type({ id: '0 < string <= 200', model: 'string <= 200', usage: usageShape })
const usageEvent = type({ type: "'message_start'", message }).or({ type: "'message_delta'", usage: usageShape })

// Validate counters independently: a null optional breakdown or a malformed
// service tier must not discard the provider's input and output totals.
function usageColumns(id: string, model: string, usage: typeof usageShape.infer) {
	const cache = usageShape.allows(usage.cache_creation) ? usage.cache_creation : {}
	const input = count(usage.input_tokens)
	const output = count(usage.output_tokens)
	const creation = count(usage.cache_creation_input_tokens)
	const read = count(usage.cache_read_input_tokens)
	if (input === null && output === null && creation === null && read === null) {
		return null
	}
	return {
		cacheCreation1hTokens: count(cache.ephemeral_1h_input_tokens),
		cacheCreation5mTokens: count(cache.ephemeral_5m_input_tokens),
		cacheCreationTokens: creation ?? 0,
		cacheReadTokens: read ?? 0,
		inputTokens: input ?? 0,
		messageId: id,
		model,
		outputTokens: output ?? 0,
		serviceTier: tier.allows(usage.service_tier) ? usage.service_tier : null,
	}
}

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
	let started: { id: string; model: string } | null = null
	let usage: typeof usageShape.infer = {}
	let events = 0
	let closed = false
	let stopped = false

	const push = createSseDataReader(
		/"usage"|"message_stop"/,
		json => {
			if (typeof json === 'object' && json !== null && 'type' in json && json.type === 'message_stop') {
				stopped = true
				return
			}
			const event = usageEvent(json)
			if (event instanceof type.errors) {
				return
			}
			if (event.type === 'message_start') {
				started = { id: event.message.id, model: event.message.model }
				usage = { ...event.message.usage }
				return
			}
			closed = true
			// A partial delta must not overwrite previously reported counters with null.
			for (const key of [
				'input_tokens',
				'output_tokens',
				'cache_creation_input_tokens',
				'cache_read_input_tokens',
			]) {
				const next = count(event.usage[key])
				if (next !== null) {
					usage[key] = next
				}
			}
			if (usageShape.allows(event.usage.cache_creation)) {
				usage.cache_creation = event.usage.cache_creation
			}
			if (tier.allows(event.usage.service_tier)) {
				usage.service_tier = event.usage.service_tier
			}
		},
		() => {
			events += 1
		},
	)

	return {
		push,
		terminalEvent: () => stopped,
		/** The reply's usage as `usage_event` columns, or null when no `message_start` arrived. */
		result() {
			return started && usageColumns(started.id, started.model, usage)
		},
		/**
		 * What a reply cut before its closing `message_delta` cost. The output total never arrived, so it
		 * is put at one token an event, which is how the providers stream: an estimate, booked because a
		 * reply that books nothing is free to whoever hangs up early.
		 */
		partial() {
			const columns = started && usageColumns(started.id, started.model, usage)
			return columns && !closed ? { ...columns, outputTokens: Math.max(columns.outputTokens, events) } : columns
		},
	}
}

/**
 * Feeds each SSE `data:` line that contains `marker` to `onData` as parsed JSON. Thousands of
 * text deltas pass per reply, so lines without the marker are never parsed.
 */
export function createSseDataReader(marker: string | RegExp, onData: (json: unknown) => void, onEvent?: () => void) {
	const decoder = new TextDecoder()
	let partialLine = ''
	const readLine = (line: string) => {
		if (!line.startsWith('data:')) {
			return
		}
		onEvent?.()
		if (typeof marker === 'string' ? !line.includes(marker) : !marker.test(line)) {
			return
		}
		let json: unknown
		try {
			json = JSON.parse(line.slice(5))
		} catch {
			return // a text delta that happened to contain the marker and got cut by the client
		}
		onData(json)
	}
	return (chunk: Uint8Array) => {
		const lines = (partialLine + decoder.decode(chunk, { stream: true })).split('\n')
		partialLine = lines.pop() ?? ''
		for (const line of lines) {
			readLine(line)
		}
	}
}

// OpenAI's Responses API, which Codex and Grok both speak. input_tokens includes the cached ones.
const responseShape = type({ id: '0 < string <= 200', model: 'string <= 200', usage: usageShape })

/** The event that closes a streamed Responses reply, carrying the whole response. */
const finalResponseEvent = type({
	type: "'response.completed' | 'response.incomplete' | 'response.failed'",
	response: 'object',
})

const responseHead = type({ id: '0 < string <= 200', model: 'string <= 200' })

const progressEvent = type({ type: "'response.created' | 'response.in_progress'", response: 'object' })

/** What a finished Responses reply cost, as `usage_event` columns; null when the body is no response. */
export function responseUsage(body: unknown) {
	const parsed = responseShape(body)
	if (parsed instanceof type.errors) {
		return null
	}
	const input = count(parsed.usage.input_tokens)
	const output = count(parsed.usage.output_tokens)
	if (input === null && output === null) {
		return null
	}
	const details = parsed.usage.input_tokens_details
	const cached = usageShape.allows(details) ? (count(details.cached_tokens) ?? 0) : 0
	return {
		cacheCreation1hTokens: null,
		cacheCreation5mTokens: null,
		cacheCreationTokens: 0,
		cacheReadTokens: cached,
		inputTokens: Math.max(0, (input ?? 0) - cached),
		messageId: parsed.id,
		model: parsed.model,
		outputTokens: output ?? 0,
		serviceTier: null,
	}
}

/** Reads the final response of a streamed Responses reply while its body passes through. */
export function createResponsesReader() {
	let final: object | null = null
	let latest: ReturnType<typeof responseUsage> = null
	let started: { id: string; model: string } | null = null
	let events = 0
	// Most providers report only at close. Retain any earlier usage if a stream breaks.
	const push = createSseDataReader(
		/"usage"|"response\.(?:completed|incomplete|failed)"/,
		json => {
			const event = finalResponseEvent(json)
			if (!(event instanceof type.errors)) {
				final = event.response
				latest = responseUsage(final) ?? latest
			} else if (progressEvent.allows(json)) {
				latest = responseUsage(json.response) ?? latest
				const opened = responseHead(json.response)
				started = opened instanceof type.errors ? started : opened
			}
		},
		() => {
			events += 1
		},
	)
	return {
		push,
		/** The closing event's response, which a client that asked for no stream gets as the body. */
		response: () => final,
		terminalEvent: () => final !== null,
		result: () => latest,
		/** As the Messages reader's `partial()`: a reply cut before its closing event reported no usage at all. */
		partial: () =>
			latest ??
			(started && {
				cacheCreation1hTokens: null,
				cacheCreation5mTokens: null,
				cacheCreationTokens: 0,
				cacheReadTokens: 0,
				inputTokens: 0,
				messageId: started.id,
				model: started.model,
				outputTokens: events,
				serviceTier: null,
			}),
	}
}
