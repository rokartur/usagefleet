import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as DbModule from '../db'
import type { Device } from '../db/schema'
import type * as DataModule from './data'
import type { GroupBlock } from './data'

// The pool's accounts are the only rows sendPool reads when no reply carries limits or usage.
let accounts: { id: string; provider: 'claude'; poolPriority: number | null }[] = []

// Cast as in device-auth.test.ts: the stub is the query builder under test.
vi.mock(import('../db'), () => ({
	db: {
		select: () => ({ from: () => ({ where: () => ({ orderBy: async () => accounts }) }) }),
	} as unknown as typeof DbModule.db,
}))
vi.mock(import('./pool-oauth'), () => ({ poolAccessToken: async account => `token-${account.id}` }))
vi.mock(import('./cli-version'), () => ({ cliVersion: async () => '1.0.0' }))
// The limit the device's group used up on the whole pool, as deviceBlock reports it.
let groupBlocked: GroupBlock | null = null
vi.mock(import('./data'), async importOriginal => ({
	...(await importOriginal()),
	deviceBlock: () => groupBlocked,
	getLiveDashboards: Object.assign(async () => [], { size: () => 0 }),
	loadGuardSwitches: async () => ({ blockOnSessionLimit: true, blockOnWeeklyLimit: true }),
	// Cast as the db stub: deviceBlock above is what reads it.
	stackForBlock: () => ({ modelLimits: [] }) as unknown as ReturnType<typeof DataModule.stackForBlock>,
}))

const { readClosing, sendPool } = await import('./pool')

const device = { groupId: null, id: 'd1', userId: 'u1' } as Device

const pooled = (...ids: string[]) =>
	ids.map(id => ({
		fiveHourPct: 10,
		fiveHourResetsAt: null,
		id,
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
		return typeof answer === 'number' ? Response.json({}, { status: answer }) : answer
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
	groupBlocked = null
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

	it('refuses without asking upstream when the group used up its slice of the pool', async () => {
		accounts = pooled('over-10', 'free-10')
		const resetsAt = new Date(Date.now() + 3_600_000)
		groupBlocked = { costLimitUsd: null, model: null, pct: 104, resetsAt, window: 'weekly' }
		const asked = upstream({})
		const res = await send('s10')
		expect(res.status).toBe(429)
		expect(res.headers.get('x-should-retry')).toBe('false')
		await expect(res.json()).resolves.toMatchObject({
			error: { message: expect.stringContaining('104% of its weekly budget') },
		})
		expect(asked).toStrictEqual([])
	})
})
