import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { PoolProvider } from '@usagefleet/shared/usage/pool'
import { type } from 'arktype'
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto'
import { and, eq, isNotNull, isNull, or, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { db } from '../db'
import { claudeAccounts } from '../db/schema'

export const connectedPoolAccount = () => isNotNull(claudeAccounts.oauthSealed)

// Each provider issues subscription tokens only to its own CLI's public OAuth client.
const CLIENTS = {
	claude: { id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e', tokenUrl: 'https://platform.claude.com/v1/oauth/token' },
	codex: { id: 'app_EMoamEEZ73f0CkXaXp7hrann', tokenUrl: 'https://auth.openai.com/oauth/token' },
	// shortcut: endpoints copied from https://auth.x.ai/.well-known/openid-configuration, read it if xAI moves them.
	grok: { id: 'b1a00492-073a-47ea-816f-4c329264a828', tokenUrl: 'https://auth.x.ai/oauth2/token' },
} as const

const CLAUDE_AUTHORIZE_URL = 'https://claude.ai/oauth/authorize'
// Anthropic's own page: it shows the `code#state` the user pastes back, so no callback reaches us.
const CLAUDE_REDIRECT_URI = 'https://platform.claude.com/oauth/code/callback'
// Inference and the account's identity only: a pool token cannot mint API keys.
const CLAUDE_SCOPES = 'user:profile user:inference'

const CODEX_AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize'
// The only redirect OpenAI allows this client. Nothing listens there: the user pastes the address it lands on.
const CODEX_REDIRECT_URI = 'http://localhost:1455/auth/callback'

const GROK_DEVICE_URL = 'https://auth.x.ai/oauth2/device/code'
const GROK_SCOPES = 'openid profile email offline_access grok-cli:access api:access'

const REFRESH_MARGIN_MS = 5 * 60_000

// The identity strings land in Postgres, so each one is capped.
const tokenResponse = type({
	access_token: 'string',
	'refresh_token?': 'string',
	expires_in: 'number',
	'id_token?': 'string',
	'account?': { 'uuid?': '0 < string <= 100', 'email_address?': 'string <= 200' },
	'organization?': { 'name?': 'string <= 200' },
})

const idTokenClaims = type({
	'sub?': '0 < string <= 200',
	'email?': 'string <= 200',
	'https://api.openai.com/auth?': { 'chatgpt_account_id?': '0 < string <= 100' },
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

function pkce() {
	const verifier = randomBytes(32).toString('base64url')
	return {
		challenge: createHash('sha256').update(verifier).digest('base64url'),
		state: randomBytes(32).toString('hex'),
		verifier,
	}
}

/** A started login. The verifier and state go to the browser and come back with the pasted code. */
export function startClaudeLogin() {
	const { challenge, state, verifier } = pkce()
	const params = new URLSearchParams({
		client_id: CLIENTS.claude.id,
		code: 'true',
		code_challenge: challenge,
		code_challenge_method: 'S256',
		redirect_uri: CLAUDE_REDIRECT_URI,
		response_type: 'code',
		scope: CLAUDE_SCOPES,
		state,
	})
	return { state, url: `${CLAUDE_AUTHORIZE_URL}?${params}`, verifier }
}

/** A started ChatGPT login, the same shape as {@link startClaudeLogin}. */
export function startCodexLogin() {
	const { challenge, state, verifier } = pkce()
	const params = new URLSearchParams({
		client_id: CLIENTS.codex.id,
		code_challenge: challenge,
		code_challenge_method: 'S256',
		codex_cli_simplified_flow: 'true',
		id_token_add_organizations: 'true',
		prompt: 'login',
		redirect_uri: CODEX_REDIRECT_URI,
		response_type: 'code',
		scope: 'openid email profile offline_access',
		state,
	})
	return { state, url: `${CODEX_AUTHORIZE_URL}?${params}`, verifier }
}

/** The code of a pasted `code#state`, or null when the paste is not this login's. */
export function pastedCode(pasted: string, state: string): string | null {
	const [code, pastedState] = pasted.trim().split('#')
	return code && pastedState === state ? code : null
}

/** The code of the pasted address the ChatGPT login landed on, or null when it is not this login's. */
export function pastedRedirect(pasted: string, state: string): string | null {
	if (!URL.canParse(pasted.trim())) {
		return null
	}
	const params = new URL(pasted.trim()).searchParams
	const code = params.get('code')
	return code && params.get('state') === state ? code : null
}

/** The claims of an id_token that came straight from the provider's token endpoint, so unverified. */
function idClaims(idToken: string | undefined) {
	const payload = idToken?.split('.')[1]
	if (!payload) {
		return null
	}
	const claims = idTokenClaims(JSON.parse(Buffer.from(payload, 'base64url').toString()))
	if (claims instanceof type.errors) {
		throw new TypeError(`id_token claims: ${claims.summary}`)
	}
	return claims
}

async function requestTokens(provider: PoolProvider, grant: Record<string, string>) {
	const client = CLIENTS[provider]
	const fields = { client_id: client.id, ...grant }
	// Anthropic takes JSON, OpenAI and xAI a form.
	const res = await fetch(client.tokenUrl, {
		body: provider === 'claude' ? JSON.stringify(fields) : new URLSearchParams(fields),
		headers: {
			accept: 'application/json',
			'content-type': provider === 'claude' ? 'application/json' : 'application/x-www-form-urlencoded',
		},
		method: 'POST',
		signal: AbortSignal.timeout(15_000),
	})
	const json: unknown = await res.json().catch(() => null)
	if (!res.ok) {
		return { error: type({ error: 'string <= 100' }).allows(json) ? json.error : null, status: res.status }
	}
	const parsed = tokenResponse(json)
	if (parsed instanceof type.errors) {
		throw new TypeError(`${provider} token response: ${parsed.summary}`)
	}
	const claims = idClaims(parsed.id_token)
	const extId = {
		claude: parsed.account?.uuid,
		codex: claims?.['https://api.openai.com/auth']?.chatgpt_account_id,
		grok: claims?.sub,
	}[provider]
	return {
		email: parsed.account?.email_address ?? claims?.email ?? null,
		extId: extId ?? null,
		orgName: parsed.organization?.name ?? null,
		tokens: {
			access: parsed.access_token,
			expiresAt: Date.now() + parsed.expires_in * 1000,
			// A provider that does not rotate the refresh token omits it on refresh.
			refresh: parsed.refresh_token ?? grant.refresh_token ?? '',
		},
	}
}

type Granted = Exclude<Awaited<ReturnType<typeof requestTokens>>, { status: number }>

/** Puts a freshly granted account in the user's pool. */
async function storeAccount(userId: string, provider: PoolProvider, result: Granted) {
	if (!result.extId) {
		throw new Error(`The ${provider} sign-in did not name the account`)
	}
	if (!result.tokens.refresh) {
		throw new Error(`The ${provider} sign-in granted no refresh token`)
	}
	const identity = {
		...(result.email && { email: result.email }),
		...(result.orgName && { orgName: result.orgName }),
		oauthSealed: await seal(result.tokens),
	}
	// An existing collector row may carry device-supplied readings. Only a
	// reconnection to an active grant can keep server-observed windows.
	const keepPoolReading = (column: AnyPgColumn) => sql`case when ${connectedPoolAccount()} then ${column} end`
	const [connected] = await db
		.insert(claudeAccounts)
		.values({ extId: result.extId, id: randomUUID(), provider, userId, ...identity })
		.onConflictDoUpdate({
			set: {
				...identity,
				fiveHourPct: keepPoolReading(claudeAccounts.fiveHourPct),
				fiveHourResetsAt: keepPoolReading(claudeAccounts.fiveHourResetsAt),
				hiddenAt: null,
				limitSource: keepPoolReading(claudeAccounts.limitSource),
				limitsReportedAt: keepPoolReading(claudeAccounts.limitsReportedAt),
				modelLimits: keepPoolReading(claudeAccounts.modelLimits),
				provider,
				sevenDayPct: keepPoolReading(claudeAccounts.sevenDayPct),
				sevenDayResetsAt: keepPoolReading(claudeAccounts.sevenDayResetsAt),
				updatedAt: new Date(),
				weeklySurfaces: keepPoolReading(claudeAccounts.weeklySurfaces),
			},
			setWhere: or(isNull(claudeAccounts.oauthSealed), eq(claudeAccounts.provider, provider)),
			target: [claudeAccounts.userId, claudeAccounts.extId],
		})
		.returning({ id: claudeAccounts.id })
	if (!connected) {
		throw new Error('Another provider already uses this account identifier in the pool')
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
	const result = await requestTokens('claude', {
		code,
		code_verifier: login.verifier,
		grant_type: 'authorization_code',
		redirect_uri: CLAUDE_REDIRECT_URI,
		state: login.state,
	})
	if ('status' in result) {
		throw new Error(`Anthropic refused the code (${result.status})`)
	}
	await storeAccount(userId, 'claude', result)
}

/** Trades the code in the pasted redirect address for tokens and puts that ChatGPT account in the pool. */
export async function connectCodexAccount(
	userId: string,
	login: { state: string; verifier: string },
	pasted: string,
): Promise<void> {
	const code = pastedRedirect(pasted, login.state)
	if (!code) {
		throw new Error('Paste the whole localhost address the ChatGPT sign-in ended on')
	}
	const result = await requestTokens('codex', {
		code,
		code_verifier: login.verifier,
		grant_type: 'authorization_code',
		redirect_uri: CODEX_REDIRECT_URI,
	})
	if ('status' in result) {
		throw new Error(`OpenAI refused the code (${result.status})`)
	}
	await storeAccount(userId, 'codex', result)
}

const deviceCodeResponse = type({
	device_code: '0 < string <= 2000',
	user_code: '0 < string <= 100',
	verification_uri: 'string.url <= 2000',
	'verification_uri_complete?': 'string.url <= 2000',
	'interval?': 'number.integer > 0',
})

/** Starts xAI's device login: the user opens the url and confirms the code, the browser polls {@link pollGrokLogin}. */
export async function startGrokLogin() {
	const res = await fetch(GROK_DEVICE_URL, {
		body: new URLSearchParams({ client_id: CLIENTS.grok.id, scope: GROK_SCOPES }),
		headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
		method: 'POST',
		signal: AbortSignal.timeout(15_000),
	})
	if (!res.ok) {
		throw new Error(`xAI refused the device login (${res.status})`)
	}
	const parsed = deviceCodeResponse(await res.json())
	if (parsed instanceof type.errors) {
		throw new TypeError(`xAI device code: ${parsed.summary}`)
	}
	const url = parsed.verification_uri_complete ?? parsed.verification_uri
	// The browser opens it as a link: `string.url` alone would also pass `javascript:`.
	if (!url.startsWith('https://')) {
		throw new TypeError('xAI device code: the verification url is not https')
	}
	return {
		deviceCode: parsed.device_code,
		intervalSec: parsed.interval ?? 5,
		url,
		userCode: parsed.user_code,
	}
}

/** One poll of a started device login (RFC 8628): 'connected' once the user confirmed, else when to ask again. */
export async function pollGrokLogin(
	userId: string,
	deviceCode: string,
): Promise<'connected' | 'pending' | 'slow_down'> {
	const result = await requestTokens('grok', {
		device_code: deviceCode,
		grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
	})
	if (!('status' in result)) {
		await storeAccount(userId, 'grok', result)
		return 'connected'
	}
	if (result.error === 'authorization_pending' || result.error === 'slow_down') {
		return result.error === 'slow_down' ? 'slow_down' : 'pending'
	}
	throw new Error(`xAI ended the device login (${result.error ?? result.status})`)
}

const usable = (tokens: StoredTokens, rejected?: string) =>
	tokens.access !== rejected && tokens.expiresAt - REFRESH_MARGIN_MS > Date.now()

const refreshing = new Map<string, Promise<string | null>>()

/**
 * An access token of a pool account, or null when the account cannot serve now.
 * `rejected` is a token the provider just answered 401 to, which forces a refresh.
 */
export async function poolAccessToken(
	account: { id: string; oauthSealed: string; provider: PoolProvider },
	rejected?: string,
): Promise<string | null> {
	const stored = await unseal(account.oauthSealed)
	if (usable(stored, rejected)) {
		return stored.access
	}
	// Anthropic and OpenAI rotate the refresh token on use: two refreshes at once would kill one of them.
	const key = `${account.provider}:${account.id}`
	let flight = refreshing.get(key)
	if (!flight) {
		flight = refresh(account.id, account.provider, rejected).finally(() => refreshing.delete(key))
		refreshing.set(key, flight)
	}
	return flight
}

async function refresh(accountId: string, provider: PoolProvider, rejected?: string): Promise<string | null> {
	// Read again: the caller's row may predate a refresh that finished a moment ago.
	const account = and(eq(claudeAccounts.id, accountId), eq(claudeAccounts.provider, provider))
	const [row] = await db.select({ oauthSealed: claudeAccounts.oauthSealed }).from(claudeAccounts).where(account)
	if (!row?.oauthSealed) {
		return null
	}
	const stored = await unseal(row.oauthSealed)
	if (usable(stored, rejected)) {
		return stored.access
	}
	// Both outcomes belong only to the grant we read before the network call.
	const grant = and(account, eq(claudeAccounts.oauthSealed, row.oauthSealed))
	const result = await requestTokens(provider, {
		grant_type: 'refresh_token',
		refresh_token: stored.refresh,
		...(provider === 'codex' && { scope: 'openid profile email' }),
	})
	if ('status' in result) {
		if (result.status === 400 || result.status === 401) {
			// The grant is dead (revoked, or the subscription ended): out of the pool until reconnected.
			console.error(`pool: ${provider} refused the refresh token of account ${accountId} (${result.status})`)
			await db.update(claudeAccounts).set({ oauthSealed: null }).where(grant)
		}
		return null
	}
	const [updated] = await db
		.update(claudeAccounts)
		.set({ oauthSealed: await seal(result.tokens) })
		.where(grant)
		.returning({ id: claudeAccounts.id })
	return updated ? result.tokens.access : null
}
