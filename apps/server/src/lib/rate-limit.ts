// Lightweight in-memory fixed-window rate limiter. Adequate for a self-hosted
// single-instance deployment; swap for a shared store if you scale horizontally.

import { BlockList, isIP } from 'node:net'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { type } from 'arktype'
import type { Type } from 'arktype'

interface Bucket {
	count: number
	resetAt: number
	/** Kept so eviction can tell a bucket that is actively refusing requests from
	 *  one that is merely occupying space. */
	limit: number
}

const buckets = new Map<string, Bucket>()

export interface RateResult {
	ok: boolean
	/** Seconds until the window resets (for Retry-After). */
	retryAfter: number
}

/** Hard ceiling on distinct live buckets, so a flood of unique keys cannot
 *  exhaust memory (and cannot make the prune below an unbounded scan). */
const MAX_BUCKETS = 10_000

// These keys are issued by the server, unlike the address keys in the request limiter.
// Keep them separate so a burst of new addresses cannot reset a partly spent day.
const daily = new Map<string, { count: number; resetAt: number }>()
const DAY_MS = 24 * 60 * 60 * 1000

/** Reject an exhausted device before buffering its next upload. The check is
 *  only an optimisation, since other uploads may pass while the body arrives. */
export function rowsExhausted(key: string, limit: number): boolean {
	const bucket = daily.get(key)
	return bucket !== undefined && bucket.resetAt > Date.now() && bucket.count >= limit
}

/** How many keys hold a day's budget at once: every device and account of a large server, at ~100 bytes each. */
const MAX_DAILY = 100_000

/** Reserve before yielding to the insert. Settle against the same bucket even if
 *  the insert finishes after expiry and a new budget has already opened. */
export function reserveRows(key: string, limit: number, rows: number) {
	const now = Date.now()
	let bucket = daily.get(key)
	if (!bucket || bucket.resetAt <= now) {
		// All windows have the same duration, so insertion order is expiry order,
		// once a key that opens a new day leaves its old place in that order.
		daily.delete(key)
		for (const [id, entry] of daily) {
			if (entry.resetAt > now) {
				break
			}
			daily.delete(id)
		}
		if (daily.size >= MAX_DAILY) {
			// Only a signed-in device mints a key, so a full table is a server this large, not a flood of
			// strangers. Its next device uploads uncounted: refusing it would hold back honest usage for a day.
			return () => {
				// nothing was reserved, so nothing settles
			}
		}
		bucket = { count: 0, resetAt: now + DAY_MS }
		daily.set(key, bucket)
	}
	if (bucket.count + rows > limit) {
		return null
	}
	bucket.count += rows
	return (stored: number) => {
		bucket.count -= rows - stored
	}
}

/** `cost` is what the call spends: 1 for a request, or a count (rows stored) for a volume budget. */
export function rateLimit(key: string, limit: number, windowMs: number, cost = 1): RateResult {
	const now = Date.now()

	if (buckets.size >= MAX_BUCKETS) {
		// Drop what is not currently refusing anything: an expired window enforces
		// nothing, and neither does a bucket still under its limit. A bucket AT its
		// limit is actively throttling someone, so evicting it would hand exactly
		// the caller causing the flood a free reset — those survive this pass.
		for (const [k, b] of buckets) {
			if (buckets.size < MAX_BUCKETS) {
				break
			}
			if (b.resetAt <= now || b.count < b.limit) {
				buckets.delete(k)
			}
		}
		// Still full means every remaining bucket is actively throttling. Nothing
		// can be freed without losing enforcement, so stay bounded by dropping the
		// oldest-inserted (Map keeps insertion order) and accept the reset.
		for (const k of buckets.keys()) {
			if (buckets.size < MAX_BUCKETS) {
				break
			}
			buckets.delete(k)
		}
	}

	let b = buckets.get(key)
	if (!b || b.resetAt <= now) {
		b = { count: 0, limit, resetAt: now + windowMs }
		buckets.set(key, b)
	}
	b.count += cost
	if (b.count > limit) {
		return {
			ok: false,
			retryAfter: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
		}
	}
	return { ok: true, retryAfter: 0 }
}

/** Whether TRUST_PROXY names a proxy whose forwarded headers we accept. Off (the
 *  shipped default) means client-supplied headers are ignored entirely, so every
 *  pre-auth throttle falls back to one shared bucket. Exported because auth.ts
 *  gates its own proxy warning on the same answer — two readings of this env var
 *  that disagreed would leave a half-configured deployment silent. */
export function proxyTrusted(): boolean {
	const trust = process.env.TRUST_PROXY
	return !!trust && trust !== 'false' && trust !== '0'
}

/**
 * `TRUSTED_PROXIES` as better-auth will accept it: the addresses (IPs or CIDR ranges) of the proxies
 * that appear inside `X-Forwarded-For`. It cannot read `TRUST_PROXY`, which is a hop count, so this
 * is a second knob for the same promise: the app port is reachable only through those proxies.
 *
 * Entries are validated here because better-auth drops malformed ones with only a log line.
 * Counting the raw strings would let a typo read as "configured" while the effective list is empty.
 */
export function trustedProxies(raw = process.env.TRUSTED_PROXIES ?? ''): string[] {
	return raw
		.split(',')
		.map(entry => entry.trim())
		.filter(entry => {
			// Mirrors better-auth's own parseCIDR: split on the LAST slash, digits only in the
			// prefix. A looser check would accept "10.0.0.0/" or "/0x8", which it drops, and a list
			// that parses here but not there is the silent half-configuration this exists to prevent.
			const slash = entry.lastIndexOf('/')
			const version = isIP(slash === -1 ? entry : entry.slice(0, slash))
			if (!version) {
				return false
			}
			if (slash === -1) {
				return true
			}
			const prefix = entry.slice(slash + 1)
			return /^\d+$/.test(prefix) && Number(prefix) <= (version === 4 ? 32 : 128)
		})
}

function family(address: string): 'ipv4' | 'ipv6' | null {
	const version = isIP(address)
	return version === 4 ? 'ipv4' : version === 6 ? 'ipv6' : null
}

function blockList(proxies: string[]): BlockList {
	const list = new BlockList()
	for (const entry of proxies) {
		const slash = entry.lastIndexOf('/')
		const address = slash === -1 ? entry : entry.slice(0, slash)
		const type = family(address)
		if (type && slash === -1) {
			list.addAddress(address, type)
		} else if (type) {
			list.addSubnet(address, Number(entry.slice(slash + 1)), type)
		}
	}
	return list
}

export type ChainFault = 'short' | 'unlisted' | 'proxy'

/**
 * Where a forwarded chain contradicts the two proxy settings, or null when it agrees with them.
 * The settings state one promise twice, so a real chain can check one against the other:
 * - `short`: fewer addresses than `hops`. The count is too high: a proxy replaces the header where
 *   the count expects it to append.
 * - `unlisted`: an address right of the one taken as the caller is not a listed proxy. Something
 *   other than a proxy wrote the entry being trusted: the count is too high, the list is incomplete,
 *   or the request came around the proxy. The one fault where a caller may pick its own bucket.
 * - `proxy`: the address taken as the caller is itself a listed proxy. The count is too low, and
 *   callers share their proxy's bucket.
 * An empty list checks only the length: the count alone names no address.
 */
export function chainFault(parts: string[], hops: number, proxies: string[]): ChainFault | null {
	if (parts.length < hops) {
		return 'short'
	}
	if (proxies.length === 0) {
		return null
	}
	const list = blockList(proxies)
	const listed = (address: string) => {
		const type = family(address)
		return type !== null && list.check(address, type)
	}
	if (parts.slice(parts.length - hops + 1).some(address => !listed(address))) {
		return 'unlisted'
	}
	return listed(parts[parts.length - hops] ?? '') ? 'proxy' : null
}

const FAULT_TEXT: Record<ChainFault, string> = {
	proxy: "TRUST_PROXY took an address listed in TRUSTED_PROXIES for the caller: the hop count is too low, so callers share their proxy's rate-limit bucket.",
	short: 'X-Forwarded-For held fewer addresses than TRUST_PROXY counts: the hop count is too high, so those callers share one rate-limit bucket.',
	unlisted:
		'an address right of the caller in X-Forwarded-For is not in TRUSTED_PROXIES: TRUST_PROXY is too high, the list is incomplete, or the app port is reachable without the proxy. A caller may be choosing its own rate-limit bucket.',
}

const reported = new Set<ChainFault>()

/** Once per fault and process, and never the addresses: a misconfiguration is one fact, and the
 *  log is not a place for callers' IPs. Production only, like the boot warning in auth.ts. */
function reportChain(parts: string[], hops: number): void {
	if (process.env.NODE_ENV !== 'production' || reported.size === 3) {
		return
	}
	const fault = chainFault(parts, hops, trustedProxies())
	if (fault && !reported.has(fault)) {
		reported.add(fault)
		console.warn(`[usagefleet] ${FAULT_TEXT[fault]} See .env.example.`)
	}
}

/**
 * Rate-limit key derived from the client IP.
 *
 * `X-Forwarded-For` is client-controlled, so trusting its leftmost value lets an
 * attacker mint a fresh bucket per request and defeat the pre-auth throttle. We
 * only parse it when `TRUST_PROXY` is set (the operator runs a reverse proxy
 * that appends a trustworthy entry), and then read from the RIGHT — the entries
 * your own infrastructure appended — skipping `hops` proxies. Leftmost (forged)
 * entries are ignored, including when the header is shorter than `hops`: that
 * means TRUST_PROXY overstates the real hop count, and every remaining entry is
 * attacker-supplied, so we fall back to the shared bucket rather than trust one.
 * `X-Real-IP` is not consulted at all: a proxy that sets it overwrites the whole
 * value, so it carries no evidence of having been through one.
 *
 * The honest limit of all of this: nothing here can tell a request that actually
 * traversed the proxy from one that reached the app directly carrying a
 * hand-written `X-Forwarded-For`. Reading from the right only defeats forged
 * entries PREPENDED to a genuine chain. So TRUST_PROXY is a promise by the
 * operator that the app port is not reachable except through the proxy — which
 * is why compose publishes on 127.0.0.1 (docker-compose.yml) rather than on all
 * interfaces. Expose the port directly with TRUST_PROXY set and every limit here
 * is opt-out: the caller picks their own bucket.
 *
 * Default (no trusted proxy, which is what the shipped compose file is): ignore
 * all client-supplied headers and use a single shared bucket. Strict but
 * unspoofable — device ingestion is keyed on the token hash, not the IP, so this
 * mostly throttles anonymous spam.
 */
export function clientIp(req: Request): string {
	const trust = process.env.TRUST_PROXY
	if (!proxyTrusted()) {
		return 'anon'
	}

	const hops =
		trust === 'true' ? 1 : Number.isFinite(Number(trust)) && Number(trust) > 0 ? Math.floor(Number(trust)) : 1

	const xff = req.headers.get('x-forwarded-for')
	if (xff) {
		const parts = xff
			.split(',')
			.map(s => s.trim())
			.filter(Boolean)
		reportChain(parts, hops)
		const client = parts[parts.length - hops]
		if (client) {
			return client
		}
	}
	return 'anon'
}

/**
 * The request as better-auth may see it. Its own throttle (3 sign-ins per 10 s) believes an
 * `X-Forwarded-For` of exactly one address even with no proxy configured, so on a port reachable
 * without a proxy every caller would pick its bucket and guess passwords unthrottled. With no
 * trusted proxy the header is the client's own word, and it is replaced by `peer`, the address the
 * connection came from. Dropping it alone left every caller in one bucket, where three wrong
 * sign-ins from anyone locked the form for everyone. Behind a proxy nobody declared, `peer` is the
 * proxy and the bucket is shared again, which is what `.env.example` promises for `TRUST_PROXY=false`.
 */
export function withoutForgedIp(req: Request, peer?: string): Request {
	if (proxyTrusted() || (!peer && !req.headers.has('x-forwarded-for'))) {
		return req
	}
	const headers = new Headers(req.headers)
	if (peer) {
		headers.set('x-forwarded-for', peer)
	} else {
		headers.delete('x-forwarded-for')
	}
	return new Request(req, { headers })
}

export function tooMany(retryAfter: number): Response {
	return Response.json({ error: 'rate limited' }, { headers: { 'retry-after': String(retryAfter) }, status: 429 })
}

/** True when `key` has already spent its budget in the current window, without
 *  consuming any of it. Pair with `rateLimit` as the spend: check this before
 *  doing work an unauthenticated caller can trigger, spend only when that work
 *  turns out to be a miss, so honest callers never draw down a shared bucket. */
export function budgetExhausted(key: string, limit: number): boolean {
	const b = buckets.get(key)
	return b !== undefined && b.resetAt > Date.now() && b.count >= limit
}

/** The most a web or sign-in request carries: a form, a push subscription, a password. */
const WEB_BODY_MAX = 256 * 1024

/**
 * The response that refuses a body the web routes will not take, or undefined. Elysia and better-auth
 * buffer and parse a body before any session or origin check, so without this an anonymous caller
 * makes the server hold the listener's whole 33 MB each time. The collector and pool routes cap
 * their own bodies after the device token is checked.
 */
export function oversizedWebBody(request: Request): Response | undefined {
	if (new URL(request.url).pathname.startsWith('/api/v1/')) {
		return undefined
	}
	const declared = request.headers.get('content-length')
	// A body of unknown length is one no browser sends here; its size could only be counted by reading it.
	const unknown = declared === null && request.headers.has('transfer-encoding')
	if (unknown || Number(declared ?? 0) > WEB_BODY_MAX) {
		return Response.json({ error: 'payload too large' }, { headers: { 'cache-control': 'no-store' }, status: 413 })
	}
	return undefined
}

/** Bodies being read right now, per sender. An entry lives only while a read is open, so the map stays small. */
const reading = new Map<string, number>()
/** A machine running a dozen agents still reads its bodies one or two at a time: a read takes milliseconds. */
const MAX_READING = 8
/** Past this a body is not arriving, it is being held open. */
const READ_DEADLINE_MS = 60_000

const gunzipOffThread = promisify(gunzip)

/**
 * Read and JSON-parse a request body, refusing to buffer more than `maxBytes`.
 *
 * `content-length` alone is not enough: it is absent on chunked requests, so a
 * header-only check is bypassed by simply not sending one. This counts the bytes
 * actually received and aborts mid-stream. A gzip body is inflated, and `maxBytes` bounds what comes out too.
 *
 * Takes the caller's schema so the whole "body → typed value, or a response to
 * return" job lives here: every failure (too big, not JSON, wrong shape) comes
 * back as a ready `Response`, and `value` arrives parsed rather than `unknown`.
 *
 * `sender` names who is uploading, for the bodies of megabytes: the cap bounds one body, and only
 * a count of the bodies one sender has in flight, each with a deadline, bounds what they hold together.
 */
export async function readJsonCapped<S extends Type>(
	req: Request,
	maxBytes: number,
	schema: S,
	sender?: string,
): Promise<{ ok: true; value: S['infer'] } | { ok: false; response: Response }> {
	const encoding = req.headers.get('content-encoding')?.toLowerCase()
	if (encoding !== undefined && encoding !== 'gzip') {
		return { ok: false, response: Response.json({ error: 'unsupported content encoding' }, { status: 415 }) }
	}
	const declared = Number(req.headers.get('content-length') ?? 0)
	if (Number.isFinite(declared) && declared > maxBytes) {
		return tooBig()
	}
	if (sender !== undefined && (reading.get(sender) ?? 0) >= MAX_READING) {
		return { ok: false, response: tooMany(1) }
	}

	const reader = req.body?.getReader()
	if (!reader) {
		return badJson()
	}

	let body: Buffer
	const chunks: Uint8Array[] = []
	let total = 0
	let late = false
	const deadline =
		sender === undefined
			? undefined
			: setTimeout(() => {
					late = true
					void reader.cancel().catch(() => null)
				}, READ_DEADLINE_MS)
	if (sender !== undefined) {
		reading.set(sender, (reading.get(sender) ?? 0) + 1)
	}
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) {
				break
			}
			total += value.length
			if (total > maxBytes) {
				await reader.cancel()
				return tooBig()
			}
			chunks.push(value)
		}
		if (late) {
			return { ok: false, response: Response.json({ error: 'request body timed out' }, { status: 408 }) }
		}
		body = Buffer.concat(chunks)
		if (encoding === 'gzip') {
			// Only once it all arrived: inflated as it came, 32 KB sent and then held open would pin 32 MB here.
			body = await gunzipOffThread(body, { maxOutputLength: maxBytes })
		}
	} catch (error) {
		return error instanceof RangeError ? tooBig() : badJson()
	} finally {
		clearTimeout(deadline)
		if (sender !== undefined) {
			const left = (reading.get(sender) ?? 1) - 1
			if (left > 0) {
				reading.set(sender, left)
			} else {
				reading.delete(sender)
			}
		}
	}

	let raw: unknown
	try {
		raw = JSON.parse(new TextDecoder().decode(body))
	} catch {
		return badJson()
	}

	const parsed = schema(raw)
	return parsed instanceof type.errors
		? {
				ok: false,
				response: Response.json({ detail: parsed.summary, error: 'invalid payload' }, { status: 400 }),
			}
		: { ok: true, value: parsed }
}

function tooBig() {
	return {
		ok: false as const,
		response: Response.json({ error: 'payload too large' }, { status: 413 }),
	}
}

function badJson() {
	return {
		ok: false as const,
		response: Response.json({ error: 'invalid payload' }, { status: 400 }),
	}
}
