import type { TokenCounts, UsageRecord } from './types'

/**
 * Version digits of a raw model id, ignoring the "[1m]" context-variant tag and a
 * -YYYYMMDD snapshot date, so single-number versions work as well as major.minor:
 * "opus-5[1m]" → ["5"], "opus-4-8-20251101" → ["4","8"], "3-5-sonnet-…" → ["3","5"].
 */
export function versionParts(model: string): string[] {
	return (
		model
			.replace(/\[.*$/, '')
			.replace(/-\d{8}$/, '')
			.match(/\d+/g) ?? []
	)
}

/** USD per 1M tokens. Public Claude API list prices from
 *  https://platform.claude.com/docs/en/about-claude/pricing — the $ column, and
 *  the starting point for limit math: a split weighs each key by list-price cost
 *  unless the account fitted its own multipliers on top (see `calibration.ts`).
 *  A subscription's limit meter is not billed at these prices and is measurably
 *  not proportional to them, so a raw dollar figure is a proxy, never the meter.
 *
 *  `cacheWrite` is the 1-hour write rate (2× base input), used only when a user
 *  opts into 1h caching. The default 5m rate is derived as 1.25× base input.
 *  `cacheRead` is the cache-hit rate (0.1× base input). */
interface Price {
	input: number
	output: number
	cacheWrite: number
	cacheRead: number
}

/** One record's list-price cost, per token bucket. Same keys as {@link Price}
 *  so a per-bucket weight vector shares the shape. Sums to the total USD. */
export type CostBuckets = Price

// Fable 5 / Mythos 5: the frontier tier ($10/$50 per MTok).
const FABLE: Price = { cacheRead: 1, cacheWrite: 20, input: 10, output: 50 }
// Opus 4.5 and later (4.5 / 4.6 / 4.7 / 4.8): the current Opus tier.
const OPUS_CURRENT: Price = {
	cacheRead: 0.5,
	cacheWrite: 10,
	input: 5,
	output: 25,
}
// Opus 4.0 / 4.1 (deprecated/retired): the legacy Opus tier.
const OPUS_LEGACY: Price = {
	cacheRead: 1.5,
	cacheWrite: 30,
	input: 15,
	output: 75,
}
// Sonnet 3.5 / 4 / 4.5 / 4.6 all share one rate.
const SONNET: Price = { cacheRead: 0.3, cacheWrite: 6, input: 3, output: 15 }
// Haiku 4.5 (current tier).
const HAIKU_CURRENT: Price = {
	cacheRead: 0.1,
	cacheWrite: 2,
	input: 1,
	output: 5,
}
// Haiku 3.5 (legacy tier).
const HAIKU_LEGACY: Price = {
	cacheRead: 0.08,
	cacheWrite: 1.6,
	input: 0.8,
	output: 4,
}

/** Comparable version number ("opus-4-8" → 4.8, "opus-5" → 5). Minor is a single
 *  digit in practice, so major + minor/10 orders versions correctly. */
function versionOf(m: string): number | null {
	const [major, minor] = versionParts(m)
	return major ? Number(major) + Number(minor ?? 0) / 10 : null
}

/** Anthropic publishes no pricing API, so we read LiteLLM's community-maintained
 *  price map (per-token, incl. cache rates) and fall back to the tiers above for
 *  ids it doesn't list or when the fetch fails. */
const PRICE_SOURCE = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'

/** model id (lowercase) → list price, populated by refreshPrices(). */
const fetched = new Map<string, Price>()

/** Model id as logged -> its price. A split prices every message of a week, and an account logs a
 *  dozen ids; device-reported, so bounded. Emptied when the feed's prices change. */
const resolved = new Map<string, Price>()
const MAX_RESOLVED = 1000

const PRICE_TTL_MS = 86_400_000
/** How long a failed attempt holds the slot. Long enough that a hard outage
 *  can't turn every dashboard load into an outbound fetch, short enough that a
 *  single bad boot doesn't pin the fallback tiers for a whole day. */
const PRICE_RETRY_MS = 60_000

let nextRefreshAt = 0

/** The feed is about 2 MB; past this it is not the file this code was written against. */
const FEED_MAX_BYTES = 16 * 1024 * 1024
/** Far more models than the three providers list, so a feed of junk ids cannot fill the map. */
const FEED_MAX_MODELS = 5000
// Per token. The cheapest model listed costs about $0.02 a million tokens and the dearest $600: a
// price outside this band is a typo or a planted value, and one such weight would move every
// account's split and every cost limit that reads it.
const MIN_TOKEN_PRICE = 1e-10
const MAX_TOKEN_PRICE = 2e-3

const tokenPrice = (value: unknown): value is number =>
	typeof value === 'number' && value >= MIN_TOKEN_PRICE && value <= MAX_TOKEN_PRICE

/**
 * The prices in LiteLLM's map that can be trusted as list prices: a known provider, an id of sane
 * length and every rate inside the band. The feed is a file on a third party's branch, fetched
 * unpinned so that new models get priced, so each entry is checked instead of the source.
 */
export function parsePriceFeed(data: unknown): Map<string, Price> {
	const prices = new Map<string, Price>()
	if (typeof data !== 'object' || data === null) {
		return prices
	}
	for (const [id, m] of Object.entries(data as Record<string, Record<string, unknown> | null>)) {
		if (prices.size >= FEED_MAX_MODELS) {
			break
		}
		// OpenAI and xAI for the Codex and Grok accounts of the pool; xAI's ids carry an "xai/" prefix.
		if (id.length > 200 || !['anthropic', 'openai', 'xai'].includes(String(m?.litellm_provider))) {
			continue
		}
		const input = m?.input_cost_per_token
		const output = m?.output_cost_per_token
		// The feed's bare cache_creation cost is the 5m rate; cacheWrite here is 1h.
		const write = m?.cache_creation_input_token_cost_above_1hr ?? null
		const read = m?.cache_read_input_token_cost ?? null
		if (!tokenPrice(input) || !tokenPrice(output)) {
			continue
		}
		if ((write !== null && !tokenPrice(write)) || (read !== null && !tokenPrice(read))) {
			continue
		}
		prices.set(id.toLowerCase().replace(/^xai\//, ''), {
			cacheRead: (read ?? input * 0.1) * 1e6,
			cacheWrite: (write ?? input * 2) * 1e6,
			input: input * 1e6,
			output: output * 1e6,
		})
	}
	return prices
}

/** The body as text, or a throw once it passes `maxBytes`: `res.json()` would buffer whatever is sent. */
async function textUpTo(res: Response, maxBytes: number) {
	const reader = res.body?.getReader()
	if (!reader) {
		return ''
	}
	const decoder = new TextDecoder()
	let text = ''
	let total = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) {
			return text + decoder.decode()
		}
		total += value.length
		if (total > maxBytes) {
			await reader.cancel()
			throw new Error('price feed too large')
		}
		text += decoder.decode(value, { stream: true })
	}
}

/** Refresh the fetched price map, at most once a day per process. Never throws:
 *  a failure leaves whatever we already have (or the hardcoded tiers) in place.
 *  Call before pricing anything; the priceFor() callers are all sync. */
export async function refreshPrices(): Promise<void> {
	if (Date.now() < nextRefreshAt) {
		return
	}
	// Claim a short slot first so parallel loads don't stampede. Only a run that
	// actually parsed prices extends it to a full day.
	nextRefreshAt = Date.now() + PRICE_RETRY_MS
	try {
		const res = await fetch(PRICE_SOURCE, {
			signal: AbortSignal.timeout(10_000),
		})
		if (!res.ok) {
			return
		}
		const prices = parsePriceFeed(JSON.parse(await textUpTo(res, FEED_MAX_BYTES)))
		// A feed with nothing usable in it is a broken one: the last good prices stay.
		if (prices.size === 0) {
			return
		}
		// Rebuilt, not merged: an id the feed withdrew or stopped pricing sanely falls back to the tiers.
		fetched.clear()
		resolved.clear()
		for (const [id, price] of prices) {
			fetched.set(id, price)
		}
		nextRefreshAt = Date.now() + PRICE_TTL_MS
	} catch {
		// offline / rate-limited / malformed — keep the previous prices and retry soon
	}
}

export function priceFor(model: string | null | undefined): Price {
	if (!model) {
		return SONNET
	} // unknown → sonnet-tier fallback
	const known = resolved.get(model)
	if (known) {
		return known
	}
	const price = lookUpPrice(model)
	if (resolved.size < MAX_RESOLVED) {
		resolved.set(model, price)
	}
	return price
}

function lookUpPrice(model: string): Price {
	const m = model.toLowerCase()
	// Exact id first, then progressively looser: "claude-opus-5[1m]" → "claude-opus-5",
	// "claude-opus-4-8-20251101" → "claude-opus-4-8" (dated snapshots the feed omits).
	const base = m.replace(/\[.*$/, '')
	const live = fetched.get(m) ?? fetched.get(base) ?? fetched.get(base.replace(/-\d{8}$/, ''))
	if (live) {
		return live
	}
	const v = versionOf(m)
	if (m.includes('fable') || m.includes('mythos')) {
		return FABLE
	}
	if (m.includes('opus')) {
		return v !== null && v < 4.5 ? OPUS_LEGACY : OPUS_CURRENT
	}
	if (m.includes('haiku')) {
		return v !== null && v < 4.5 ? HAIKU_LEGACY : HAIKU_CURRENT
	}
	// shortcut: a GPT or Grok model the feed lacks is priced as Sonnet; add their tiers if the feed often misses them.
	return SONNET
}

/** USD list-price cost of a set of token counts, split by token bucket.
 *  Anthropic's limit meter does not weigh the four buckets the way its price
 *  list does (measurably: cache reads cost ~50× less than output but barely
 *  move the limit at all), so calibration fits a multiplier per bucket — which
 *  only works if the buckets it fits are exactly the ones the total is made of.
 *  Hence one decomposition, summed by {@link costForTokens}. */
export function costBuckets(t: TokenCounts, model: string | null): CostBuckets {
	const p = priceFor(model)
	const oneHour = t.cacheCreation1hTokens ?? 0
	// The rest is 5m: the API's TTL when a request names none, and what rows from logs without the split mostly were.
	const fiveMinute = Math.max(0, t.cacheCreationTokens - oneHour)
	return {
		cacheRead: (t.cacheReadTokens * p.cacheRead) / 1_000_000,
		cacheWrite: (fiveMinute * p.input * 1.25 + oneHour * p.cacheWrite) / 1_000_000,
		input: (t.inputTokens * p.input) / 1_000_000,
		output: (t.outputTokens * p.output) / 1_000_000,
	}
}

/** USD cost of a set of token counts under one model's list price. */
export function costForTokens(t: TokenCounts, model: string | null): number {
	const b = costBuckets(t, model)
	return b.input + b.output + b.cacheWrite + b.cacheRead
}

/** Cost of one record in USD. */
export function costUsd(e: UsageRecord): number {
	return costForTokens(e, e.model)
}
