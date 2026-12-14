import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { type } from 'arktype'
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto'
import { and, eq } from 'drizzle-orm'
import { db } from '../db'
import { claudeAccounts } from '../db/schema'

// Claude Code's public OAuth client: Anthropic issues subscription tokens to no other.
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
const AUTHORIZE_URL = 'https://claude.ai/oauth/authorize'
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token'
// Anthropic's own page: it shows the `code#state` the user pastes back, so no callback reaches us.
const REDIRECT_URI = 'https://platform.claude.com/oauth/code/callback'
// Inference and the account's identity only: a pool token cannot mint API keys.
const SCOPES = 'user:profile user:inference'
const REFRESH_MARGIN_MS = 5 * 60_000

// The identity strings land in Postgres, so each one is capped.
const tokenResponse = type({
	access_token: 'string',
	refresh_token: 'string',
	expires_in: 'number',
	'account?': { 'uuid?': '0 < string <= 100', 'email_address?': 'string <= 200' },
	'organization?': { 'name?': 'string <= 200' },
})

interface StoredTokens {
	access: string
	refresh: string
	expiresAt: number
}

function secret() {
	const value = process.env.BETTER_AUTH_SECRET
	if (!value) {
		throw new Error('BETTER_AUTH_SECRET is not set')
	}
	return value
}

const seal = (tokens: StoredTokens) => symmetricEncrypt({ data: JSON.stringify(tokens), key: secret() })

async function unseal(sealed: string): Promise<StoredTokens> {
	return JSON.parse(await symmetricDecrypt({ data: sealed, key: secret() }))
}

/** A started login. The verifier and state go to the browser and come back with the pasted code. */
export function startClaudeLogin() {
	const verifier = randomBytes(32).toString('base64url')
	const state = randomBytes(32).toString('hex')
	const params = new URLSearchParams({
		client_id: CLIENT_ID,
		code: 'true',
		code_challenge: createHash('sha256').update(verifier).digest('base64url'),
		code_challenge_method: 'S256',
		redirect_uri: REDIRECT_URI,
		response_type: 'code',
		scope: SCOPES,
		state,
	})
	return { state, url: `${AUTHORIZE_URL}?${params}`, verifier }
}

/** The code of a pasted `code#state`, or null when the paste is not this login's. */
export function pastedCode(pasted: string, state: string): string | null {
	const [code, pastedState] = pasted.trim().split('#')
	return code && pastedState === state ? code : null
}

async function requestTokens(grant: Record<string, string>) {
	const res = await fetch(TOKEN_URL, {
		body: JSON.stringify({ client_id: CLIENT_ID, ...grant }),
		headers: { 'content-type': 'application/json' },
		method: 'POST',
		signal: AbortSignal.timeout(15_000),
	})
	if (!res.ok) {
		return { status: res.status }
	}
	const parsed = tokenResponse(await res.json())
	if (parsed instanceof type.errors) {
		throw new TypeError(`Anthropic token response: ${parsed.summary}`)
	}
	return {
		email: parsed.account?.email_address ?? null,
		extId: parsed.account?.uuid ?? null,
		orgName: parsed.organization?.name ?? null,
		tokens: {
			access: parsed.access_token,
			expiresAt: Date.now() + parsed.expires_in * 1000,
			refresh: parsed.refresh_token,
		},
	}
}

/** Trades the pasted code for tokens and puts that Claude account in the user's pool. */
export async function connectClaudeAccount(
	userId: string,
	login: { state: string; verifier: string },
	pasted: string,
): Promise<void> {
	const code = pastedCode(pasted, login.state)
	if (!code) {
		throw new Error('Paste the whole code#state Anthropic shows')
	}
	const result = await requestTokens({
		code,
		code_verifier: login.verifier,
		grant_type: 'authorization_code',
		redirect_uri: REDIRECT_URI,
		state: login.state,
	})
	if ('status' in result) {
		throw new Error(`Anthropic refused the code (${result.status})`)
	}
	if (!result.extId) {
		throw new Error('Anthropic did not name the account')
	}
	const identity = {
		...(result.email && { email: result.email }),
		...(result.orgName && { orgName: result.orgName }),
		oauthSealed: await seal(result.tokens),
	}
	await db
		.insert(claudeAccounts)
		.values({ extId: result.extId, id: randomUUID(), userId, ...identity })
		.onConflictDoUpdate({
			set: { ...identity, hiddenAt: null, updatedAt: new Date() },
			target: [claudeAccounts.userId, claudeAccounts.extId],
		})
}

const usable = (tokens: StoredTokens, rejected?: string) =>
	tokens.access !== rejected && tokens.expiresAt - REFRESH_MARGIN_MS > Date.now()

const refreshing = new Map<string, Promise<string | null>>()

/**
 * An access token of a pool account, or null when the account cannot serve now.
 * `rejected` is a token Anthropic just answered 401 to, which forces a refresh.
 */
export async function poolAccessToken(
	account: { id: string; oauthSealed: string },
	rejected?: string,
): Promise<string | null> {
	const stored = await unseal(account.oauthSealed)
	if (usable(stored, rejected)) {
		return stored.access
	}
	// Anthropic rotates the refresh token on use: two refreshes at once would kill one of them.
	let flight = refreshing.get(account.id)
	if (!flight) {
		flight = refresh(account.id, rejected).finally(() => refreshing.delete(account.id))
		refreshing.set(account.id, flight)
	}
	return flight
}

async function refresh(accountId: string, rejected?: string): Promise<string | null> {
	// Read again: the caller's row may predate a refresh that finished a moment ago.
	const [row] = await db
		.select({ oauthSealed: claudeAccounts.oauthSealed })
		.from(claudeAccounts)
		.where(eq(claudeAccounts.id, accountId))
	if (!row?.oauthSealed) {
		return null
	}
	const stored = await unseal(row.oauthSealed)
	if (usable(stored, rejected)) {
		return stored.access
	}
	const result = await requestTokens({ grant_type: 'refresh_token', refresh_token: stored.refresh })
	if ('status' in result) {
		if (result.status === 400 || result.status === 401) {
			// The grant is dead (revoked, or the subscription ended): out of the pool until reconnected.
			console.error(`pool: Anthropic refused the refresh token of account ${accountId} (${result.status})`)
			await db
				.update(claudeAccounts)
				.set({ oauthSealed: null })
				.where(and(eq(claudeAccounts.id, accountId), eq(claudeAccounts.oauthSealed, row.oauthSealed)))
		}
		return null
	}
	await db
		.update(claudeAccounts)
		.set({ oauthSealed: await seal(result.tokens) })
		.where(eq(claudeAccounts.id, accountId))
	return result.tokens.access
}
