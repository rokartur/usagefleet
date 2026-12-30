import { afterEach, describe, expect, it, test, vi } from 'vitest'
import type * as DbModule from '../db'
import type { Device } from '../db/schema'
import type * as DataModule from './data'

const booked = vi.fn<(usage: unknown) => void>()
let accounts: { id: string; provider: 'claude'; poolPriority: number | null }[] = []

// Cast as in device-auth.test.ts: the stub is the query builder under test.
vi.mock(import('../db'), () => ({
	db: {
		select: () => ({ from: () => ({ where: () => ({ orderBy: async () => accounts }) }) }),
	} as unknown as typeof DbModule.db,
}))
vi.mock(import('./pool-oauth'), () => ({ poolAccessToken: async account => `token-${account.id}` }))
vi.mock(import('./cli-version'), () => ({ cliVersion: async () => '1.0.0' }))
let dashboard: ReturnType<typeof DataModule.stackForBlock> = null
vi.mock(import('./data'), async importOriginal => ({
	...(await importOriginal()),
	getLiveDashboards: Object.assign(async () => [], { size: () => 0 }),
	configuredSlice: async () => null,
	insertUsage: async ([usage]) => {
		booked(usage)
		return []
	},
	loadRollingCostBlock: async () => null,
	loadGuardSwitches: async () => ({ blockOnSessionLimit: true, blockOnWeeklyLimit: true }),
	stackForBlock: () => dashboard,
}))

const { readClosing, refreshPoolReadings, sendPool } = await import('./pool')

const device = { groupId: null, id: 'd1', userId: 'u1' } as Device

const pooled = (...ids: string[]) =>
	ids.map(id => ({
		fiveHourPct: 10,
		fiveHourResetsAt: null,
		id,
		limitsReportedAt: new Date(),
		oauthSealed: 'sealed',
		poolPriority: null,
		provider: 'claude' as const,
		sevenDayPct: 10,
		sevenDayResetsAt: null,
	}))

/** Answers each account with its queued status or reply, 200 once the queue is empty, and logs who was asked. */
function upstream(answers: Record<string, (number | Response)[]>) {
	const asked: string[] = []
	vi.stubGlobal('fetch', async (_url: string, init: { headers: Record<string, string> }) => {
		const id = init.headers.authorization?.replace('Bearer token-', '') ?? ''
		asked.push(id)
		const answer = answers[id]?.shift() ?? 200
		return typeof answer === 'number' ? new Response(null, { status: answer }) : answer
	})
	return asked
}

const send = (session: string, model = 'claude-sonnet-4-5') =>
	sendPool(device, new Request('http://pool.test', { headers: { 'x-session-id': session } }), {
		clientStreams: false,
		path: '/messages',
		payload: { model },
		provider: 'claude',
		reply: 'native',
	})

afterEach(() => {
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
	booked.mockClear()
	dashboard = null
})

test('backs off usage reads per account and respects Retry-After', async () => {
	accounts = pooled('busy')
	const now = vi.spyOn(Date, 'now').mockReturnValue(100_000_000)
	vi.spyOn(console, 'warn').mockReturnValue()
	const asked = upstream({
		other: [Response.json({})],
		busy: [new Response(null, { status: 429, headers: { 'retry-after': '180' } }), 429],
	})
	await refreshPoolReadings('u1')
	now.mockReturnValue(100_121_000)
	accounts = pooled('busy', 'other')
	await refreshPoolReadings('u1')
	expect(asked).toStrictEqual(['busy', 'other'])
	accounts = pooled('busy')
	now.mockReturnValue(100_181_000)
	await refreshPoolReadings('u1')
	now.mockReturnValue(100_390_000)
	await refreshPoolReadings('u1')
	expect(asked).toStrictEqual(['busy', 'other', 'busy'])
})

describe(readClosing, () => {
	const bytes = (text: string) => new TextEncoder().encode(text)

	it('reads the closing event a reply still had to send, then stops at its end', async () => {
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes('last words'))
				controller.enqueue(bytes('usage'))
				controller.close()
			},
		}).getReader()
		const seen: string[] = []
		await readClosing(upstream, chunk => seen.push(new TextDecoder().decode(chunk)), 1000)
		expect(seen).toStrictEqual(['last words', 'usage'])
	})

	it('gives up after the grace on a reply that keeps generating', async () => {
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes('more'))
			},
		}).getReader()
		const seen: Uint8Array[] = []
		const started = Date.now()
		await readClosing(upstream, chunk => seen.push(chunk), 50)
		expect(seen).toHaveLength(1)
		expect(Date.now() - started).toBeLessThan(1000)
	})
})

describe(sendPool, () => {
	it.each([true, false])('detects a Claude stream ending with message_stop=%s', async complete => {
		accounts = pooled('eof')
		const warn = vi.spyOn(console, 'warn').mockReturnValue()
		const data = `data: {"type":"message_start","message":{"id":"m","model":"claude","usage":{"input_tokens":7}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n${
			complete ? 'data: {"type":"message_stop"}\n\n' : ''
		}`
		upstream({
			eof: [new Response(data, { headers: { 'content-type': 'text/event-stream', 'request-id': 'req_test' } })],
		})
		const res = await sendPool(device, new Request('http://pool.test'), {
			clientStreams: true,
			path: '/messages',
			payload: { model: 'claude', stream: true },
			provider: 'claude',
			reply: 'native',
		})
		await expect(res.text()).resolves.toBe(data)
		const warning = [
			'pool: interrupted stream',
			expect.objectContaining({ reason: 'upstream_eof', requestId: 'req_test', terminalEvent: false }),
		]
		expect(warn.mock.calls).toStrictEqual(complete ? [] : [warning])
	})

	it('reads the closing usage once when a disconnect races an in-flight pull', async () => {
		accounts = pooled('stream')
		const warn = vi.spyOn(console, 'warn').mockReturnValue()
		const client = new AbortController()
		let stream!: ReadableStreamDefaultController<Uint8Array>
		const upstreamBody = new ReadableStream<Uint8Array>({
			start(controller) {
				stream = controller
			},
		})
		const event = (value: object) => stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`))
		vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
			init.signal?.addEventListener('abort', () => stream.error(new Error('aborted')))
			return new Response(upstreamBody, { headers: { 'content-type': 'text/event-stream' } })
		})
		const result = await sendPool(device, new Request('http://pool.test', { signal: client.signal }), {
			clientStreams: true,
			path: '/messages',
			payload: { model: 'claude', stream: true },
			provider: 'claude',
			reply: 'native',
		})
		const reader = result.body!.getReader()
		event({ message: { id: 'm', model: 'claude', usage: { input_tokens: 7 } }, type: 'message_start' })
		await reader.read()
		const pending = reader.read()
		client.abort()
		event({ type: 'message_delta', usage: { output_tokens: 80 } })
		stream.close()
		await expect(pending).resolves.toMatchObject({ done: true })
		await vi.waitFor(() => expect(booked).toHaveBeenCalledOnce())
		expect(warn).toHaveBeenCalledWith(
			'pool: interrupted stream',
			expect.objectContaining({ reason: 'client_disconnect', terminalEvent: false }),
		)
		expect(booked).toHaveBeenCalledWith(
			expect.objectContaining({ inputTokens: 7, outputTokens: 80, uuid: 'pool:m' }),
		)
	})

	it('warns without logging reply content when the provider sent no usable counters', async () => {
		accounts = pooled('missing')
		const warn = vi.spyOn(console, 'warn').mockReturnValue()
		upstream({ missing: [Response.json({ content: 'sensitive' })] })
		await send('missing')
		expect(booked).not.toHaveBeenCalled()
		expect(warn).toHaveBeenCalledWith('pool: claude reply ended without usable usage')
	})

	it('applies a manual reorder to an existing session and fails over on 429', async () => {
		accounts = pooled('original', 'preferred')
		const asked = upstream({ preferred: [429] })
		await send('reordered')
		accounts = pooled('preferred', 'original').map((a, poolPriority) => ({ ...a, poolPriority }))
		await send('reordered')
		await send('reordered')
		expect(asked).toStrictEqual(['original', 'preferred', 'original', 'original'])
	})

	it('moves a request off an account that answers 429 and leaves that account alone afterwards', async () => {
		accounts = pooled('full-1', 'free-1')
		const asked = upstream({ 'full-1': [429] })
		await expect(send('s1')).resolves.toHaveProperty('status', 200)
		await expect(send('s1')).resolves.toHaveProperty('status', 200)
		expect(asked).toStrictEqual(['full-1', 'free-1', 'free-1'])
	})

	it('answers 429 only when every account refused', async () => {
		accounts = pooled('full-2', 'full-3')
		upstream({ 'full-2': [429], 'full-3': [429] })
		await expect(send('s2')).resolves.toHaveProperty('status', 429)
	})

	it('asks again when a passing 429 parked every account', async () => {
		accounts = pooled('busy-3', 'busy-4')
		const asked = upstream({ 'busy-3': [429], 'busy-4': [429] })
		await expect(send('s3')).resolves.toHaveProperty('status', 429)
		await expect(send('s3')).resolves.toHaveProperty('status', 200)
		expect(asked).toStrictEqual(['busy-3', 'busy-4', 'busy-3'])
	})

	it('asks a parked account when the only other one is full until its reset', async () => {
		accounts = pooled('busy-9')
		const asked = upstream({ 'busy-9': [429] })
		await send('s9')
		const full = { sevenDayPct: 100, sevenDayResetsAt: new Date(Date.now() + 3_600_000) }
		accounts = [...pooled('busy-9'), ...pooled('full-9').map(a => ({ ...a, ...full }))]
		await expect(send('s9')).resolves.toHaveProperty('status', 200)
		expect(asked).toStrictEqual(['busy-9', 'busy-9'])
	})

	it('moves a request off an account that answers 403 without pinning the session to it', async () => {
		accounts = pooled('banned-4', 'free-4')
		const asked = upstream({ 'banned-4': [403, 403] })
		await expect(send('s4')).resolves.toHaveProperty('status', 200)
		await expect(send('s4')).resolves.toHaveProperty('status', 200)
		expect(asked).toStrictEqual(['banned-4', 'free-4', 'free-4'])
	})

	it('relays the 403 when every account refused', async () => {
		accounts = pooled('banned-5')
		upstream({ 'banned-5': [403] })
		await expect(send('s5')).resolves.toHaveProperty('status', 403)
	})

	it('moves a request off an account whose organization the provider disabled', async () => {
		accounts = pooled('disabled-7', 'free-7')
		const error = { message: 'This organization has been disabled.', type: 'invalid_request_error' }
		upstream({ 'disabled-7': [Response.json({ error, type: 'error' }, { status: 400 })] })
		await expect(send('s7')).resolves.toHaveProperty('status', 200)
	})

	it("relays the client's own 400 without asking another account", async () => {
		accounts = pooled('first-8', 'second-8')
		const asked = upstream({ 'first-8': [400] })
		await expect(send('s8')).resolves.toHaveProperty('status', 400)
		expect(asked).toStrictEqual(['first-8'])
	})

	// A weekly cap on one model answers 429 while the account still serves the others.
	it('keeps an account that refused one model open for another', async () => {
		accounts = pooled('capped-6')
		const asked = upstream({ 'capped-6': [429] })
		await expect(send('s6', 'claude-opus-4-5')).resolves.toHaveProperty('status', 429)
		await expect(send('s6', 'claude-sonnet-4-5')).resolves.toHaveProperty('status', 200)
		expect(asked).toStrictEqual(['capped-6', 'capped-6'])
	})

	it.each([
		{ weeklyBudgetPct: 104, weeklyCostUsd: 0, reason: 'weekly budget' },
		{ weeklyBudgetPct: 0, weeklyCostUsd: 26, reason: 'weekly $25 cost limit' },
	])('keeps blocking on the $reason after 15 quiet minutes', async ({ weeklyBudgetPct, weeklyCostUsd, reason }) => {
		accounts = pooled('over-10', 'free-10')
		const resetsAt = new Date(Date.now() + 3_600_000)
		dashboard = {
			connected: true,
			fiveHourResetsAt: null,
			groups: [
				{
					groupId: device.groupId,
					name: 'group',
					sessionAccountPct: 0,
					sessionBudgetPct: 0,
					sessionCostLimitUsd: null,
					sessionCostUsd: 0,
					slicePct: 50,
					watchOnly: false,
					weeklyAccountPct: weeklyBudgetPct / 2,
					weeklyBudgetPct,
					weeklyCostLimitUsd: 25,
					weeklyCostUsd,
				},
			],
			modelLimits: [],
			reportedAt: new Date(Date.now() - 3_600_000),
			sevenDayResetsAt: resetsAt,
		}
		const asked = upstream({})
		const res = await send('s10')
		expect(res.status).toBe(429)
		expect(res.headers.get('x-should-retry')).toBe('false')
		await expect(res.json()).resolves.toMatchObject({
			error: { message: expect.stringContaining(`104% of its ${reason}`) },
		})
		expect(asked).toStrictEqual([])
	})
})
