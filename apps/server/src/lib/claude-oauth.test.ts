import { symmetricEncrypt } from 'better-auth/crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as DbModule from '../db'

const SECRET = 'test-secret-test-secret-test-secret'
vi.stubEnv('BETTER_AUTH_SECRET', SECRET)

// One claude_account row is all the database poolAccessToken reads and writes.
const row: { oauthSealed: string | null } = { oauthSealed: null }

// Cast as in device-auth.test.ts: the stub is the two query builders under test.
vi.mock(import('../db'), () => ({
	db: {
		select: () => ({ from: () => ({ where: async () => [row] }) }),
		update: () => ({
			set: (values: { oauthSealed: string | null }) => ({
				where: async () => {
					row.oauthSealed = values.oauthSealed
				},
			}),
		}),
	} as unknown as typeof DbModule.db,
}))

const { pastedCode, poolAccessToken, startClaudeLogin } = await import('./claude-oauth')

const sealed = (access: string, expiresAt: number) =>
	symmetricEncrypt({ data: JSON.stringify({ access, expiresAt, refresh: `refresh-of-${access}` }), key: SECRET })

afterEach(() => {
	vi.unstubAllGlobals()
})

describe(startClaudeLogin, () => {
	it('asks Anthropic for inference only, with a PKCE challenge of its verifier', async () => {
		const { state, url, verifier } = startClaudeLogin()
		const params = new URL(url).searchParams
		const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
		expect(params.get('code_challenge')).toBe(Buffer.from(digest).toString('base64url'))
		expect(params.get('state')).toBe(state)
		expect(params.get('scope')).toBe('user:profile user:inference')
	})
})

describe(pastedCode, () => {
	it("takes the code of this login's paste and refuses another login's", () => {
		expect(pastedCode(' abc#state-1\n', 'state-1')).toBe('abc')
		expect(pastedCode('abc#state-2', 'state-1')).toBeNull()
		expect(pastedCode('abc', 'state-1')).toBeNull()
	})
})

describe(poolAccessToken, () => {
	it('hands out a token that still has time left without asking Anthropic', async () => {
		const fetchMock = vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>()
		vi.stubGlobal('fetch', fetchMock)
		row.oauthSealed = await sealed('live', Date.now() + 3_600_000)
		await expect(poolAccessToken({ id: 'a1', oauthSealed: row.oauthSealed })).resolves.toBe('live')
		expect(fetchMock).not.toHaveBeenCalled()
	})

	// Anthropic rotates the refresh token: a second refresh with the old one would kill the grant.
	it('refreshes an expired token once for requests that arrive together', async () => {
		const fetchMock = vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>(async () =>
			Response.json({ access_token: 'fresh', expires_in: 3600, refresh_token: 'rotated' }),
		)
		vi.stubGlobal('fetch', fetchMock)
		row.oauthSealed = await sealed('old', Date.now() - 1000)
		const account = { id: 'a2', oauthSealed: row.oauthSealed }
		await expect(Promise.all([poolAccessToken(account), poolAccessToken(account)])).resolves.toStrictEqual([
			'fresh',
			'fresh',
		])
		expect(fetchMock).toHaveBeenCalledOnce()
		// A request still holding the stale row gets the stored token, not a third refresh.
		await expect(poolAccessToken(account)).resolves.toBe('fresh')
		expect(fetchMock).toHaveBeenCalledOnce()
	})

	it('takes an account out of the pool when Anthropic refuses its refresh token', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>(
				async () => new Response('{}', { status: 400 }),
			),
		)
		row.oauthSealed = await sealed('dead', Date.now() - 1000)
		await expect(poolAccessToken({ id: 'a3', oauthSealed: row.oauthSealed })).resolves.toBeNull()
		expect(row.oauthSealed).toBeNull()
	})
})
