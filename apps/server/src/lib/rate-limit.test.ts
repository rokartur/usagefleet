import { gzipSync } from 'node:zlib'
import { type } from 'arktype'
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import {
	budgetExhausted,
	chainFault,
	clientIp,
	rateLimit,
	oversizedWebBody,
	readJsonCapped,
	reserveRows,
	rowsExhausted,
	trustedProxies,
	withoutForgedIp,
} from './rate-limit'

function req(headers: Record<string, string>): Request {
	return new Request('http://x.test', { headers })
}

const orig = process.env.TRUST_PROXY
afterEach(() => {
	if (orig === undefined) {
		delete process.env.TRUST_PROXY
	} else {
		process.env.TRUST_PROXY = orig
	}
})

describe('rateLimit as a volume budget', () => {
	it('spends the cost of a call and reports the budget spent', () => {
		const key = `rows:${Math.random()}`
		expect(budgetExhausted(key, 1000)).toBeFalsy()
		expect(rateLimit(key, 1000, 60_000, 600).ok).toBeTruthy()
		expect(budgetExhausted(key, 1000)).toBeFalsy()
		expect(rateLimit(key, 1000, 60_000, 600).ok).toBeFalsy()
		expect(budgetExhausted(key, 1000)).toBeTruthy()
	})
})

describe(reserveRows, () => {
	it('charges concurrent inserts before they finish and refunds duplicate rows and failed inserts', () => {
		const key = 'rows:concurrent'
		const first = reserveRows(key, 1000, 600)
		expect(first).not.toBeNull()
		expect(reserveRows(key, 1000, 500)).toBeNull()
		const second = reserveRows(key, 1000, 400)
		expect(second).not.toBeNull()
		expect(rowsExhausted(key, 1000)).toBeTruthy()
		first?.(450)
		expect(rowsExhausted(key, 1000)).toBeFalsy()
		second?.(0)
		expect(reserveRows(key, 1000, 551)).toBeNull()
		expect(reserveRows(key, 1000, 550)).not.toBeNull()
	})

	it('keeps partially spent days separate from anonymous request buckets', () => {
		const key = 'rows:isolated'
		reserveRows(key, 1000, 900)?.(900)
		for (let i = 0; i < 12_000; i++) {
			rateLimit(`anonymous:${i}`, 10, 60_000)
		}
		expect(reserveRows(key, 1000, 101)).toBeNull()
	})

	it('never applies a late refund to a new day', () => {
		vi.useFakeTimers()
		try {
			const key = 'rows:midnight'
			const late = reserveRows(key, 10, 10)
			vi.advanceTimersByTime(86_400_000)
			expect(reserveRows(key, 10, 10)).not.toBeNull()
			late?.(0)
			expect(reserveRows(key, 10, 1)).toBeNull()
		} finally {
			vi.useRealTimers()
		}
	})
})

describe(withoutForgedIp, () => {
	const signIn = () =>
		new Request('http://x.test/api/auth/sign-in/email', {
			body: '{"email":"a@b.co"}',
			headers: { cookie: 's=1', 'x-forwarded-for': '1.2.3.4' },
			method: 'POST',
		})

	it('drops a client-written X-Forwarded-For when no proxy is trusted, and keeps the rest', async () => {
		delete process.env.TRUST_PROXY
		const seen = withoutForgedIp(signIn())
		expect(seen.headers.get('x-forwarded-for')).toBeNull()
		expect(seen.headers.get('cookie')).toBe('s=1')
		expect(seen.method).toBe('POST')
		expect(seen.url).toBe('http://x.test/api/auth/sign-in/email')
		await expect(seen.text()).resolves.toBe('{"email":"a@b.co"}')
	})

	it('names the connection itself as the caller when no proxy is trusted', () => {
		delete process.env.TRUST_PROXY
		expect(withoutForgedIp(signIn(), '203.0.113.7').headers.get('x-forwarded-for')).toBe('203.0.113.7')
		const bare = new Request('http://x.test/api/auth/sign-in/email', { method: 'POST' })
		expect(withoutForgedIp(bare, '203.0.113.7').headers.get('x-forwarded-for')).toBe('203.0.113.7')
		expect(withoutForgedIp(bare)).toBe(bare)
	})

	it('hands the request on untouched behind a trusted proxy', () => {
		process.env.TRUST_PROXY = 'true'
		const req = signIn()
		expect(withoutForgedIp(req)).toBe(req)
	})
})

describe(trustedProxies, () => {
	it('keeps addresses and ranges of both families and drops what better-auth would drop', () => {
		expect(
			trustedProxies(
				' 203.0.113.10, 173.245.48.0/20 ,2400:cb00::/32, 10.0.0.0/, 10.0.0.0/33, /0x8, proxy.local,',
			),
		).toStrictEqual(['203.0.113.10', '173.245.48.0/20', '2400:cb00::/32'])
	})
})

describe(chainFault, () => {
	const edge = ['173.245.48.0/20', '2400:cb00::/32']

	it('agrees with a chain whose proxy entries are all listed', () => {
		// forged, caller, edge address appended by the proxy next to the app
		expect(chainFault(['9.9.9.9', '198.51.100.7', '173.245.50.1'], 2, edge)).toBeNull()
		expect(chainFault(['2001:db8::7', '2400:cb00:12::1'], 2, edge)).toBeNull()
		expect(chainFault(['198.51.100.7'], 1, edge)).toBeNull()
	})

	it('names a count higher than the chain is long', () => {
		expect(chainFault(['173.245.50.1'], 2, edge)).toBe('short')
		expect(chainFault(['173.245.50.1'], 2, [])).toBe('short')
	})

	it('names an entry that no listed proxy wrote', () => {
		// The proxy passed the edge's header through instead of appending: the entry taken
		// as the caller is whatever the client sent.
		expect(chainFault(['9.9.9.9', '198.51.100.7'], 2, edge)).toBe('unlisted')
		expect(chainFault(['9.9.9.9', 'not-an-address'], 2, edge)).toBe('unlisted')
	})

	it('names a proxy taken for the caller', () => {
		expect(chainFault(['198.51.100.7', '173.245.50.1'], 1, edge)).toBe('proxy')
	})

	it('checks only the length when no proxy is listed', () => {
		expect(chainFault(['9.9.9.9', '198.51.100.7'], 2, [])).toBeNull()
	})
})

describe(clientIp, () => {
	it('reports a chain that contradicts the settings once, in production, without the addresses', () => {
		const warn = vi.spyOn(console, 'warn').mockReturnValue()
		vi.stubEnv('NODE_ENV', 'production')
		vi.stubEnv('TRUSTED_PROXIES', '173.245.48.0/20')
		vi.stubEnv('TRUST_PROXY', '2')
		try {
			const forged = req({ 'x-forwarded-for': '9.9.9.9, 198.51.100.7' })
			expect(clientIp(forged)).toBe('9.9.9.9')
			clientIp(forged)
			expect(clientIp(req({ 'x-forwarded-for': '198.51.100.7, 173.245.50.1' }))).toBe('198.51.100.7')
			expect(warn).toHaveBeenCalledOnce()
			expect(warn.mock.calls[0]?.[0]).toContain('not in TRUSTED_PROXIES')
			expect(warn.mock.calls[0]?.[0]).not.toContain('9.9.9.9')
		} finally {
			vi.unstubAllEnvs()
			warn.mockRestore()
		}
	})

	it('ignores forgeable X-Forwarded-For when no proxy is trusted (default)', () => {
		delete process.env.TRUST_PROXY
		expect(clientIp(req({ 'x-forwarded-for': '1.2.3.4' }))).toBe('anon')
	})

	it('ignores X-Forwarded-For when TRUST_PROXY=false', () => {
		process.env.TRUST_PROXY = 'false'
		expect(clientIp(req({ 'x-forwarded-for': '1.2.3.4, 5.6.7.8' }))).toBe('anon')
	})

	it('reads the rightmost (proxy-appended) entry with TRUST_PROXY=true', () => {
		process.env.TRUST_PROXY = 'true'
		// attacker forged 9.9.9.9; our single proxy appended the real client IP
		expect(clientIp(req({ 'x-forwarded-for': '9.9.9.9, 5.6.7.8' }))).toBe('5.6.7.8')
	})

	it('skips N proxy hops from the right with TRUST_PROXY=2', () => {
		process.env.TRUST_PROXY = '2'
		// forged, real-client, proxy1  → 2 trusted hops → real client at index len-2
		expect(clientIp(req({ 'x-forwarded-for': '9.9.9.9, 1.1.1.1, 2.2.2.2' }))).toBe('1.1.1.1')
	})

	it('falls back to the shared bucket when TRUST_PROXY overstates the hop count', () => {
		process.env.TRUST_PROXY = '3'
		// Every entry here is attacker-supplied, including X-Real-IP: this branch is
		// reached precisely when the request did not come through the proxy that
		// would have overwritten these. Honouring either would let the caller pick
		// their own rate-limit key and mint a fresh bucket per request.
		expect(clientIp(req({ 'x-forwarded-for': '9.9.9.9', 'x-real-ip': '8.8.8.8' }))).toBe('anon')
	})

	it('never trusts X-Real-IP, with or without a trusted proxy', () => {
		for (const trust of ['true', '2', 'false']) {
			process.env.TRUST_PROXY = trust
			expect(clientIp(req({ 'x-real-ip': '8.8.8.8' }))).toBe('anon')
		}
	})
})

describe('bucket eviction', () => {
	// The map is capped, so a flood of unique keys must evict something. Evicting
	// a bucket that is already refusing requests would hand the flooder a reset,
	// which is the opposite of what the limiter is for.
	it('keeps an active throttle alive through a unique-key flood', () => {
		const victim = `victim:${Math.random()}`

		expect(rateLimit(victim, 1, 60_000).ok).toBeTruthy()
		expect(rateLimit(victim, 1, 60_000).ok).toBeFalsy() // now at its limit

		for (let i = 0; i < 12_000; i++) {
			rateLimit(`flood:${Math.random()}:${i}`, 100, 60_000)
		}

		expect(rateLimit(victim, 1, 60_000).ok).toBeFalsy()
	})
})

describe(budgetExhausted, () => {
	it('reports exhaustion without consuming budget', () => {
		const key = `miss:${Math.random()}`
		expect(budgetExhausted(key, 2)).toBeFalsy()

		rateLimit(key, 2, 60_000)
		// A pure check must not advance the count, however often it is called.
		expect(budgetExhausted(key, 2)).toBeFalsy()
		expect(budgetExhausted(key, 2)).toBeFalsy()

		rateLimit(key, 2, 60_000)
		expect(budgetExhausted(key, 2)).toBeTruthy()
	})
})

describe(readJsonCapped, () => {
	// No content-length, exactly like a chunked upload: a header-only size check
	// never sees this body at all.
	function chunked(body: string): Request {
		const stream = new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new TextEncoder().encode(body))
				c.close()
			},
		})
		return new Request('http://x.test', {
			method: 'POST',
			body: stream,
			// @ts-expect-error undici needs this for a stream body; absent from lib.dom.
			duplex: 'half',
		})
	}

	it('parses a body under the cap and returns it typed by the schema', async () => {
		const parsed = await readJsonCapped(chunked('{"a":1}'), 1024, type({ a: 'number' }))
		expect(parsed).toStrictEqual({ ok: true, value: { a: 1 } })
		// The value is the schema's output type, not `unknown`: this line is the
		// assertion, and stops compiling if the generic ever widens back.
		if (parsed.ok) {
			expectTypeOf(parsed.value.a).toEqualTypeOf<number>()
		}
	})

	/** Status of the refusal, or "accepted" when the body was let through. */
	async function refusal(
		req: Request,
		cap: number,
		schema: Parameters<typeof readJsonCapped>[2] = type('unknown'),
	): Promise<number | 'accepted'> {
		const r = await readJsonCapped(req, cap, schema)
		return r.ok ? 'accepted' : r.response.status
	}

	// The size and JSON checks run before the schema, so a refusal must not be
	// reported as a size problem just because the shape is wrong.
	it('reports a well-formed body of the wrong shape as 400', async () => {
		await expect(refusal(chunked('{"a":"not a number"}'), 1024, type({ a: 'number' }))).resolves.toBe(400)
	})

	it('rejects an oversized body that declares no content-length', async () => {
		const big = JSON.stringify({ pad: 'x'.repeat(5000) })
		await expect(refusal(chunked(big), 1024)).resolves.toBe(413)
	})

	it('rejects a declared content-length over the cap before reading the body', async () => {
		const req = new Request('http://x.test', {
			body: '{}',
			headers: { 'content-length': '999999' },
			method: 'POST',
		})
		await expect(refusal(req, 1024)).resolves.toBe(413)
	})

	it('reports malformed JSON as 400, not 413', async () => {
		await expect(refusal(chunked('not json'), 1024)).resolves.toBe(400)
	})

	const encoded = (body: Uint8Array<ArrayBuffer>, encoding = 'gzip') =>
		new Request('http://x.test', { body, headers: { 'content-encoding': encoding }, method: 'POST' })

	it('inflates a gzip body up to the cap', async () => {
		const read = await readJsonCapped(encoded(gzipSync('{"a":1}'.padEnd(100)), 'GZIP'), 100, type({ a: 'number' }))
		expect(read).toStrictEqual({ ok: true, value: { a: 1 } })
		await expect(refusal(encoded(gzipSync('{"a":1}'.padEnd(101))), 100)).resolves.toBe(413)
	})

	it('counts every member of a gzip bomb, not what its trailer claims', async () => {
		const member = gzipSync(' '.repeat(1000))
		await expect(refusal(encoded(Buffer.concat([member, member, gzipSync('1')])), 1024)).resolves.toBe(413)
	})

	it('refuses a gzip body that is cut short, altered or no gzip at all', async () => {
		const whole = gzipSync('{"a":1}')
		const altered = Buffer.from(whole)
		altered.writeUInt32LE(0, whole.length - 8)
		for (const body of [whole.subarray(0, -8), altered, Buffer.from('{"a":1}')]) {
			await expect(refusal(encoded(body), 1024)).resolves.toBe(400)
		}
	})

	it('answers 415 to any other content encoding', async () => {
		await expect(refusal(encoded(gzipSync('{}'), 'zstd'), 1024)).resolves.toBe(415)
		await expect(refusal(encoded(gzipSync('{}'), 'gzip, gzip'), 1024)).resolves.toBe(415)
	})
})

describe(oversizedWebBody, () => {
	const post = (path: string, headers: Record<string, string>) =>
		new Request(`http://x.test${path}`, { headers, method: 'POST' })

	it('refuses a large or unmeasured body before a web or sign-in route parses it', () => {
		expect(oversizedWebBody(post('/api/auth/sign-in/email', { 'content-length': '300000' }))?.status).toBe(413)
		expect(oversizedWebBody(post('/api/web/devices/create', { 'transfer-encoding': 'chunked' }))?.status).toBe(413)
	})

	it('lets through an ordinary form, a request with no body and the routes that cap their own', () => {
		expect(oversizedWebBody(post('/api/web/devices/create', { 'content-length': '2000' }))).toBeUndefined()
		expect(oversizedWebBody(post('/api/auth/sign-out', {}))).toBeUndefined()
		expect(oversizedWebBody(post('/api/v1/pool/v1/messages', { 'content-length': '30000000' }))).toBeUndefined()
	})
})

describe('readJsonCapped for a named sender', () => {
	const schema = type({ n: 'number' })
	/** A body whose first read stays open until `send` is called. */
	function held() {
		let send = () => {}
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				send = () => {
					controller.enqueue(new TextEncoder().encode('{"n":1}'))
					controller.close()
				}
			},
		})
		const request = new Request('http://x.test', { body, duplex: 'half', method: 'POST' } as RequestInit)
		return { request, send }
	}

	it('refuses the body past the ones a sender already has open, and frees the place when one ends', async () => {
		const open = Array.from({ length: 8 }, held)
		const reads = open.map(o => readJsonCapped(o.request, 1024, schema, 'device-a'))
		const ninth = await readJsonCapped(held().request, 1024, schema, 'device-a')
		expect(ninth.ok ? 200 : ninth.response.status).toBe(429)
		const other = held()
		const otherRead = readJsonCapped(other.request, 1024, schema, 'device-b')
		other.send()
		await expect(otherRead).resolves.toMatchObject({ ok: true, value: { n: 1 } })
		for (const o of open) {
			o.send()
		}
		await expect(Promise.all(reads)).resolves.toHaveLength(8)
		const next = held()
		const nextRead = readJsonCapped(next.request, 1024, schema, 'device-a')
		next.send()
		await expect(nextRead).resolves.toMatchObject({ ok: true })
	})

	it('gives up on a body that stops arriving', async () => {
		vi.useFakeTimers()
		try {
			const read = readJsonCapped(held().request, 1024, schema, 'device-slow')
			await vi.advanceTimersByTimeAsync(60_000)
			const result = await read
			expect(result.ok ? 200 : result.response.status).toBe(408)
		} finally {
			vi.useRealTimers()
		}
	})
})
