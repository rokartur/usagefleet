import { symmetricEncrypt } from 'better-auth/crypto'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as DbModule from '../db'

const SECRET = 'test-secret-test-secret-test-secret'
vi.stubEnv('BETTER_AUTH_SECRET', SECRET)

// One claude_account row is all the database poolAccessToken reads and writes.
const row: { oauthSealed: string | null } = { oauthSealed: null }
// The rows the connect flows insert.
const inserted: Record<string, unknown>[] = []

// Cast as in device-auth.test.ts: the stub is the query builders under test.
vi.mock(import('../db'), () => ({
	db: {
		insert: () => ({
			values: (values: Record<string, unknown>) => ({
				onConflictDoUpdate: ({ setWhere }: { setWhere: SQL }) => ({
					returning: async () => {
						if (!new PgDialect().sqlToQuery(setWhere).params.includes(values.provider)) {
							return []
						}
						inserted.push(values)
						return [{ id: values.id }]
					},
				}),
			}),
		}),
		select: () => ({ from: () => ({ where: async () => [{ ...row }] }) }),
		update: () => ({
			set: (values: { oauthSealed: string | null }) => ({
				where: (condition: SQL) => {
					const { params } = new PgDialect().sqlToQuery(condition)
					const matches = params.length === 3 && params[2] === row.oauthSealed
					if (matches) {
						row.oauthSealed = values.oauthSealed
					}
					return { returning: async () => (matches ? [{ id: params[0] }] : []) }
				},
			}),
		}),
	} as unknown as typeof DbModule.db,
}))

const { connectCodexAccount, pastedCode, pastedRedirect, pollGrokLogin, poolAccessToken, startClaudeLogin } =
	await import('./pool-oauth')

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
		await expect(poolAccessToken({ id: 'a1', oauthSealed: row.oauthSealed, provider: 'claude' })).resolves.toBe(
			'live',
		)
		expect(fetchMock).not.toHaveBeenCalled()
	})

	// Anthropic rotates the refresh token: a second refresh with the old one would kill the grant.
	it('refreshes an expired token once for requests that arrive together', async () => {
		const fetchMock = vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>(async () =>
			Response.json({ access_token: 'fresh', expires_in: 3600, refresh_token: 'rotated' }),
		)
		vi.stubGlobal('fetch', fetchMock)
		row.oauthSealed = await sealed('old', Date.now() - 1000)
		const account = { id: 'a2', oauthSealed: row.oauthSealed, provider: 'claude' as const }
		await expect(Promise.all([poolAccessToken(account), poolAccessToken(account)])).resolves.toStrictEqual([
			'fresh',
			'fresh',
		])
		expect(fetchMock).toHaveBeenCalledOnce()
		// A request still holding the stale row gets the stored token, not a third refresh.
		await expect(poolAccessToken(account)).resolves.toBe('fresh')
		expect(fetchMock).toHaveBeenCalledOnce()
	})

	it.each(['disconnect', 'reconnect'])('discards a refresh that finishes after %s', async change => {
		const old = await sealed('old', Date.now() - 1000)
		const replacement = change === 'disconnect' ? null : await sealed('replacement', Date.now() + 3_600_000)
		row.oauthSealed = old
		vi.stubGlobal('fetch', async () => {
			row.oauthSealed = replacement
			return Response.json({ access_token: 'fresh', expires_in: 3600, refresh_token: 'rotated' })
		})
		await expect(poolAccessToken({ id: 'race', oauthSealed: old, provider: 'claude' })).resolves.toBeNull()
		expect(row.oauthSealed).toBe(replacement)
	})

	it('takes an account out of the pool when Anthropic refuses its refresh token', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>(
				async () => new Response('{}', { status: 400 }),
			),
		)
		row.oauthSealed = await sealed('dead', Date.now() - 1000)
		await expect(
			poolAccessToken({ id: 'a3', oauthSealed: row.oauthSealed, provider: 'claude' }),
		).resolves.toBeNull()
		expect(row.oauthSealed).toBeNull()
	})

	it("refreshes a ChatGPT token with OpenAI's form and scope", async () => {
		const fetchMock = vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>(async () =>
			Response.json({ access_token: 'fresh', expires_in: 3600, refresh_token: 'rotated' }),
		)
		vi.stubGlobal('fetch', fetchMock)
		row.oauthSealed = await sealed('old', Date.now() - 1000)
		await expect(poolAccessToken({ id: 'a4', oauthSealed: row.oauthSealed, provider: 'codex' })).resolves.toBe(
			'fresh',
		)
		const [url, init] = fetchMock.mock.calls[0] ?? []
		expect(url).toBe('https://auth.openai.com/oauth/token')
		expect(Object.fromEntries(init?.body as URLSearchParams)).toStrictEqual({
			client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
			grant_type: 'refresh_token',
			refresh_token: 'refresh-of-old',
			scope: 'openid profile email',
		})
	})
})

const idToken = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`

describe(pastedRedirect, () => {
	it("takes the code of this login's redirect address and refuses another login's", () => {
		const address = 'http://localhost:1455/auth/callback?code=abc&scope=openid&state=state-1'
		expect(pastedRedirect(` ${address}\n`, 'state-1')).toBe('abc')
		expect(pastedRedirect(address, 'state-2')).toBeNull()
		expect(pastedRedirect('abc', 'state-1')).toBeNull()
	})
})

describe(connectCodexAccount, () => {
	it('names the account by its ChatGPT account id from the id_token', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>(async () =>
				Response.json({
					access_token: 'a',
					expires_in: 3600,
					id_token: idToken({
						email: 'me@example.com',
						'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' },
					}),
					refresh_token: 'r',
				}),
			),
		)
		await connectCodexAccount(
			'u1',
			{ state: 's', verifier: 'v' },
			'http://localhost:1455/auth/callback?code=c&state=s',
		)
		expect(inserted.at(-1)).toMatchObject({
			email: 'me@example.com',
			extId: 'acct-1',
			provider: 'codex',
			userId: 'u1',
		})
	})
})

describe(pollGrokLogin, () => {
	it('keeps polling while the user has not confirmed, then adds the account', async () => {
		const answers = [
			Response.json({ error: 'authorization_pending' }, { status: 400 }),
			Response.json({ error: 'slow_down' }, { status: 400 }),
			Response.json({
				access_token: 'a',
				expires_in: 3600,
				id_token: idToken({ sub: 'xai-1' }),
				refresh_token: 'r',
			}),
		]
		vi.stubGlobal(
			'fetch',
			vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>(
				async () => answers.shift() ?? new Response(null, { status: 500 }),
			),
		)
		await expect(pollGrokLogin('u1', 'dc')).resolves.toBe('pending')
		await expect(pollGrokLogin('u1', 'dc')).resolves.toBe('slow_down')
		await expect(pollGrokLogin('u1', 'dc')).resolves.toBe('connected')
		expect(inserted.at(-1)).toMatchObject({ extId: 'xai-1', provider: 'grok' })
	})

	it('ends the login when xAI says the code expired', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>(async () =>
				Response.json({ error: 'expired_token' }, { status: 400 }),
			),
		)
		await expect(pollGrokLogin('u1', 'dc')).rejects.toThrow('expired_token')
	})
})
