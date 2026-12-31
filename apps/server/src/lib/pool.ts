import { randomUUID } from 'node:crypto'
import { roundTenth } from '@usagefleet/shared/format'
import { POOL_UUID_PREFIX } from '@usagefleet/shared/usage/fold'
import { LIMITS_STALE_MS, reportedWindows } from '@usagefleet/shared/usage/limits'
import {
	codexLimitedUntil,
	codexReading,
	createResponsesReader,
	createUsageReader,
	grokLimitedUntil,
	groupHeaders,
	headerReading,
	limitedUntil,
	messageUsage,
	oauthUsageReading,
	poolHeaders,
	poolOrder,
	responseUsage,
} from '@usagefleet/shared/usage/pool'
import type { PoolProvider } from '@usagefleet/shared/usage/pool'
import { type } from 'arktype'
import { and, eq, isNotNull } from 'drizzle-orm'
import { db } from '../db'
import { claudeAccounts, deviceAccounts, devices, userSettings } from '../db/schema'
import type { Device, StoredModelLimit } from '../db/schema'
import { chatFromMessage, chatFromResponse, createChatStream } from './chat-completions'
import { cliVersion } from './cli-version'
import {
	endedFiveHour,
	freezeClosedWindows,
	groupBlock,
	forModel,
	getLiveDashboards,
	insertUsage,
	loadGuardSwitches,
	loadRollingCostBlock,
	configuredSlice,
	stackForBlock,
	recalibrateAccount,
	recordLimitChangePoint,
	recordLimitSample,
} from './data'
import type { GroupBlock } from './data'
import { authenticateDevice } from './device-auth'
import { deviceWithinLimit, overDeviceLimit } from './device-limit'
import { poolAccessToken } from './pool-oauth'

const UPSTREAM: Record<PoolProvider, string> = {
	claude: 'https://api.anthropic.com/v1',
	codex: 'https://chatgpt.com/backend-api/codex',
	// Where the Grok CLI sends its OAuth token; api.x.ai takes only API keys.
	grok: 'https://cli-chat-proxy.grok.com/v1',
}

// Each subscription token is served only to a request that looks like its own CLI's.
const CLAUDE_CODE_HEADERS = {
	'anthropic-dangerous-direct-browser-access': 'true',
	'x-app': 'cli',
}
const OAUTH_BETAS = 'claude-code-20250219,oauth-2025-04-20'
// The CLIs whose identity the pool borrows, with the version to claim while npm is out of reach.
const CLAUDE_CLI = { fallback: '2.1.346', npm: '@anthropic-ai/claude-code' }
const CODEX_CLI = { fallback: '0.177.4', npm: '@openai/codex' }
// xAI answers 426 to a Grok CLI version it considers too old.
const GROK_CLI = { fallback: '1.0.112', npm: '@xai-official/grok' }
const CLIS = { claude: CLAUDE_CLI, codex: CODEX_CLI, grok: GROK_CLI }

/** The part of a Messages request the pool reads; every other field passes through to Anthropic. */
export const MessagesBody = type({
	model: '0 < string <= 200',
	'system?': type('string').or(type('object').array()),
	'stream?': 'boolean',
	'thread?': type({ type: 'string <= 200', 'previous_message_id?': 'string <= 200' }).or('null'),
})

/** The part of a Responses request the pool reads; every other field passes through to OpenAI or xAI. */
export const ResponsesBody = type({ model: '0 < string <= 200', 'stream?': 'boolean' })

type PoolAccount = typeof claudeAccounts.$inferSelect & { oauthSealed: string }

/** One request for the pool: where it goes upstream and the dialect the client wants back. */
export interface PoolCall {
	provider: PoolProvider
	path: string
	payload: { model: string; [passedThrough: string]: unknown }
	/** The payload's message thread, when Anthropic is to keep the conversation or to go on with one it keeps. */
	thread?: typeof MessagesBody.infer.thread
	/** 'native' relays the provider's own body, 'chat' translates it to Chat Completions. */
	reply: 'native' | 'chat'
	clientStreams: boolean
}

// In-process like the rate limits: one `web` instance holds every session's pin.
const MAX_PINS = 10_000
/** Session key to the account its prompt cache lives on, least recently used first. */
const pinned = new Map<string, string>()
/** `device id:message id` of a reply in a message thread to the account that keeps the thread. */
const threads = new Map<string, string>()
/** `account id:model` to the unix ms until which its provider refuses it: a cap on one model leaves the others open. */
const limited = new Map<string, number>()

/** An Anthropic-shaped error; OpenAI clients read the same `error.message`. */
export const apiError = (status: number, kind: string, message: string, headers?: HeadersInit) =>
	Response.json({ error: { message, type: kind }, type: 'error' }, { headers, status })

/** Anthropic's own answer for a thread it does not hold, to which a client sends the whole conversation again. */
const threadNotFound = () =>
	Response.json(
		{
			error: {
				details: { error_code: 'thread_not_found' },
				message: 'No usable thread was found for `previous_message_id`.',
				type: 'not_found_error',
			},
			type: 'error',
		},
		{ status: 404 },
	)

/** The device behind a pool request, or the response that refuses it. */
export async function authenticatePool(
	req: Request,
	scope: string,
): Promise<{ device: Device } | { response: Response }> {
	const auth = await authenticateDevice(req, scope, 600)
	if ('response' in auth) {
		return auth
	}
	const { device } = auth
	if (!(await deviceWithinLimit(device))) {
		return { response: await overDeviceLimit(device.id) }
	}
	const [settings] = await db
		.select({ poolEnabled: userSettings.poolEnabled })
		.from(userSettings)
		.where(eq(userSettings.userId, device.userId))
	if (!settings?.poolEnabled) {
		return { response: apiError(403, 'permission_error', 'The pool is not enabled for this usagefleet account.') }
	}
	if (!device.poolEnabled) {
		return { response: apiError(403, 'permission_error', 'The pool is switched off for this device.') }
	}
	return { device }
}

// PostgreSQL sorts NULL last, so accounts added after a manual reorder follow the ranked ones.
export const poolAccountOrder = [claudeAccounts.poolPriority, claudeAccounts.createdAt, claudeAccounts.id]

/** The rows carry the sealed tokens: never return one to the browser. */
export async function poolAccounts(userId: string, provider?: PoolProvider): Promise<PoolAccount[]> {
	const rows = await db
		.select()
		.from(claudeAccounts)
		.where(
			and(
				eq(claudeAccounts.userId, userId),
				isNotNull(claudeAccounts.oauthSealed),
				provider && eq(claudeAccounts.provider, provider),
			),
		)
		.orderBy(claudeAccounts.provider, ...poolAccountOrder)
	return rows.flatMap(row => (row.oauthSealed === null ? [] : [{ ...row, oauthSealed: row.oauthSealed }]))
}

const sessionOf = (req: Request) =>
	(req.headers.get('x-session-id') ?? req.headers.get('session_id') ?? req.headers.get('x-grok-conv-id'))?.slice(
		0,
		200,
	) ?? null

/** Runs one request on the pool: in priority or automatic order, the next one when the provider answers 429 or 403. */
export async function sendPool(device: Device, req: Request, call: PoolCall): Promise<Response> {
	const accounts = await poolAccounts(device.userId, call.provider)
	if (accounts.length === 0) {
		return apiError(400, 'invalid_request_error', `No ${call.provider} account is connected to the pool.`)
	}
	const sessionId = sessionOf(req)
	const sessionKey = `${device.id}:${sessionId ?? ''}`
	const now = Date.now()
	const limitKey = (account: PoolAccount) => `${account.id}:${call.payload.model}`
	const { block, pool } = await poolState(device, accounts, call)
	if (block) {
		return groupBlocked(call.provider, block)
	}
	const parked = (account: PoolAccount) => Number((limited.get(limitKey(account)) ?? 0) > now)
	const payload = JSON.stringify(call.payload)

	let refused: Response | null = null
	const manual = accounts.some(a => a.poolPriority !== null)
	const threadKey = (messageId: string | undefined) => `${device.id}:${messageId}`
	const continues = call.thread?.type === 'continue'
	const threadAccountId = continues ? threads.get(threadKey(call.thread?.previous_message_id)) : undefined
	const order = poolOrder(accounts, threadAccountId ?? pinned.get(sessionKey), new Date(now), manual)
	// Parked accounts go last, not out: one passing 429 on each would close a pool whose windows have room.
	for (const account of order.toSorted((a, b) => parked(a) - parked(b))) {
		// No other account can go on with the thread, and none may see one this device did not start.
		if (continues && account.id !== threadAccountId) {
			return threadNotFound()
		}
		const res = await askAccount(account, call.path, req, payload, sessionId, call.clientStreams)
		if (!res) {
			continue
		}
		if (res.status === 429) {
			remember(limited, limitKey(account), retryAfter(call.provider, res.headers))
			recordReading(account, device, res.headers)
		}
		// Anthropic names a banned organization in the error text; Claude Code 2.1.346 matches the same words.
		const disabled = !res.ok && (await res.clone().text()).includes('organization has been disabled')
		// 403: the provider refuses this account. Not parked: a 403 about the request itself would close the whole pool.
		if (res.status === 429 || res.status === 403 || disabled) {
			refused = new Response(await res.text(), { headers: relayHeaders(res.headers), status: res.status })
			continue
		}
		remember(pinned, sessionKey, account.id)
		recordReading(account, device, res.headers)
		const reading = readingOf(call.provider, res.headers)
		const served = { ...account, ...(reading && reportedWindows(reading)) }
		// Claude Code reads Anthropic's window headers; the pool's replace the serving account's.
		const windows =
			call.provider === 'claude'
				? poolHeaders(
						accounts.map(a => (a.id === account.id ? served : a)),
						new Date(),
					)
				: {}
		const group = device.groupId === null ? undefined : pool?.groups.find(g => g.groupId === device.groupId)
		const keepThread = (messageId: string) => {
			if (call.thread) {
				remember(threads, threadKey(messageId), account.id)
			}
		}
		return relay(res, call, { ...windows, ...groupHeaders(windows, group) }, req.signal, keepThread, usage =>
			insertUsage([
				{
					...usage,
					claudeAccountId: account.id,
					deviceId: device.id,
					groupId: device.groupId,
					id: randomUUID(),
					requestId: res.headers.get('request-id') ?? res.headers.get('x-request-id'),
					sessionId,
					source: 'agent',
					ts: new Date(),
					userId: device.userId,
					uuid: `${POOL_UUID_PREFIX}${usage.messageId}`,
				},
			]),
		)
	}
	return (
		refused ?? apiError(429, 'rate_limit_error', `Every ${call.provider} account of the pool is out of its limit.`)
	)
}

/**
 * A block stops the replies whose headers carry the readings, so the last known slice and the booked
 * costs keep being enforced however old they are: the live dashboard already expires each percentage
 * at its reset and recomputes costs over the open window. A reading that has gone stale is read again
 * first, so a group is neither let through nor held back on a number Anthropic has since moved.
 * The stacked pool is also read without a block switch on a Claude call: its reply reports the group's budget.
 */
async function poolState(device: Device, accounts: PoolAccount[], call: PoolCall) {
	const switches = await loadGuardSwitches(device)
	if (!switches && call.provider !== 'claude') {
		return { block: null, pool: null }
	}
	const ids = new Set(accounts.map(a => a.id))
	// Grok reports no windows, so its accounts never get a dashboard to stack: without this a group's
	// dollar caps, the only limit that can apply to them, would never be read.
	if (call.provider === 'grok') {
		return { block: switches && (await loadRollingCostBlock(device, ids, switches)), pool: null }
	}
	const now = Date.now()
	if (accounts.some(a => a.provider === 'claude' && now - (a.limitsReportedAt?.getTime() ?? 0) > LIMITS_STALE_MS)) {
		// Throttled and time-boxed inside; on a failure the stored reading decides.
		await refreshPoolReadings(device.userId)
	}
	const [dashboards, slicePct] = await Promise.all([getLiveDashboards(device.userId), configuredSlice(device)])
	const pool = stackForBlock(dashboards, ids, { groupId: device.groupId, slicePct })
	const block = switches && pool && groupBlock(forModel(pool, call.payload.model), device.groupId, switches)
	return { block, pool }
}

/** The refusal sent instead of the request, never retried by the client before `resetsAt`. */
function groupBlocked(provider: PoolProvider, block: GroupBlock) {
	const window = block.window === 'session' ? '5h' : 'weekly'
	const limit = block.model ? `${block.model} ${window}` : window
	const budget = block.costLimitUsd === null ? 'budget' : `$${block.costLimitUsd} cost limit`
	const resets = block.resetsAt ? ` Resets ${block.resetsAt.toISOString()}.` : ''
	const headers: Record<string, string> = { 'x-should-retry': 'false' }
	if (block.resetsAt) {
		headers['retry-after'] = String(Math.max(1, Math.ceil((block.resetsAt.getTime() - Date.now()) / 1000)))
	}
	return apiError(
		429,
		'rate_limit_error',
		`usagefleet: this device's group has used ${roundTenth(block.pct)}% of its ${limit} ${budget} on the ${provider} pool, so new prompts are blocked.${resets}`,
		headers,
	)
}

function retryAfter(provider: PoolProvider, headers: Headers) {
	const now = Date.now()
	return { claude: limitedUntil, codex: codexLimitedUntil, grok: grokLimitedUntil }[provider](headers, now)
}

/** The windows a reply's headers report; null for Grok, whose replies carry none. */
function readingOf(provider: PoolProvider, headers: Headers) {
	if (provider === 'claude') {
		return headerReading(headers)
	}
	return provider === 'codex' ? codexReading(headers, Date.now()) : null
}

const modelList = type({
	'data?': type({ id: '0 < string <= 200' }).array(),
	'models?': type({ slug: '0 < string <= 200', 'context_window?': 'number | null', 'visibility?': 'string' }).array(),
})

/**
 * The models the pool serves. A Messages client (it sends `anthropic-version`) gets Anthropic's own
 * list; anyone else an OpenAI list of every connected provider's models.
 */
export async function listPoolModels(device: Device, req: Request): Promise<Response> {
	const accounts = await poolAccounts(device.userId)
	if (req.headers.has('anthropic-version')) {
		for (const account of accounts.filter(a => a.provider === 'claude')) {
			const res = await askAccount(account, '/models?limit=1000', req)
			if (res) {
				return new Response(res.body, { headers: relayHeaders(res.headers), status: res.status })
			}
		}
		return apiError(400, 'invalid_request_error', 'No Claude account is connected to the pool.')
	}
	const codexVersion = await cliVersion(CODEX_CLI)
	const paths = { claude: '/models?limit=1000', codex: `/models?client_version=${codexVersion}`, grok: '/models' }
	const lists = await Promise.all(
		(['claude', 'codex', 'grok'] as const).map(async provider => {
			for (const account of accounts.filter(a => a.provider === provider)) {
				const res = await askAccount(account, paths[provider], req)
				const parsed = res?.ok ? modelList(await res.json()) : null
				if (parsed && !(parsed instanceof type.errors)) {
					const model = (id: string, contextWindow?: number) => ({
						context_window: contextWindow,
						created: 0,
						id,
						object: 'model',
						owned_by: provider,
					})
					// Codex lists internal models too: only `visibility: list` ones show in its own picker.
					const codex = (parsed.models ?? []).filter(m => (m.visibility ?? 'list') === 'list')
					return [
						...(parsed.data ?? []).map(m => model(m.id)),
						...codex.map(m => model(m.slug, m.context_window ?? undefined)),
					]
				}
			}
			return []
		}),
	)
	return Response.json({ data: lists.flat(), object: 'list' }, { headers: { 'cache-control': 'no-store' } })
}

async function upstreamHeaders(
	account: PoolAccount,
	token: string,
	req: Request,
	sessionId: string | null,
): Promise<Record<string, string>> {
	const common = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
	if (account.provider === 'claude') {
		return {
			...common,
			...CLAUDE_CODE_HEADERS,
			'user-agent': `claude-cli/${await cliVersion(CLAUDE_CLI)}`,
			'anthropic-beta': [OAUTH_BETAS, req.headers.get('anthropic-beta')?.slice(0, 1000)]
				.filter(Boolean)
				.join(','),
			'anthropic-version': req.headers.get('anthropic-version')?.slice(0, 20) ?? '2023-06-01',
		}
	}
	if (account.provider === 'codex') {
		return {
			...common,
			originator: 'codex-tui',
			'user-agent': `codex-tui/${await cliVersion(CODEX_CLI)}`,
			// A connected ChatGPT account always has its account id as ext_id (pool-oauth.ts).
			'chatgpt-account-id': account.extId ?? '',
			...(sessionId && { session_id: sessionId }),
		}
	}
	const version = await cliVersion(GROK_CLI)
	return {
		...common,
		'user-agent': `xai-grok-workspace/${version}`,
		'x-authenticateresponse': 'authenticate-response',
		'x-grok-client-identifier': 'grok-shell',
		'x-grok-client-version': version,
		'x-xai-token-auth': 'xai-grok-cli',
		...(sessionId && { 'x-grok-conv-id': sessionId }),
	}
}

/** The provider's answer on one account, after one token refresh when it answers 401; null when the account cannot serve. */
async function askAccount(
	account: PoolAccount,
	path: string,
	req: Request,
	payload?: string,
	sessionId: string | null = null,
	streaming = false,
): Promise<Response | null> {
	const send = async (token: string) => {
		const headers = await upstreamHeaders(account, token, req, sessionId)
		const request = (signal: AbortSignal) =>
			fetch(`${UPSTREAM[account.provider]}${path}`, {
				body: payload,
				headers,
				method: payload === undefined ? 'GET' : 'POST',
				signal,
			})
		if (!streaming) {
			return request(req.signal)
		}
		// Abort immediately until the stream starts. After headers, relay owns
		// cancellation so a disconnect cannot abort the closing usage read.
		req.signal.throwIfAborted()
		const pending = new AbortController()
		const abort = () => pending.abort()
		req.signal.addEventListener('abort', abort, { once: true })
		try {
			return await request(pending.signal)
		} finally {
			req.signal.removeEventListener('abort', abort)
		}
	}
	const ask = async (token: string) => {
		const res = await send(token)
		if (res.status !== 426) {
			return res
		}
		// 426: the provider refuses the CLI version we claim. Take npm's newest and try once more.
		await res.body?.cancel()
		await cliVersion(CLIS[account.provider], { force: true })
		return send(token)
	}
	const token = await poolAccessToken(account)
	if (!token) {
		return null
	}
	const first = await ask(token)
	if (first.status !== 401) {
		return first
	}
	await first.body?.cancel()
	const refreshed = await poolAccessToken(account, token)
	if (!refreshed) {
		return null
	}
	const second = await ask(refreshed)
	if (second.status !== 401) {
		return second
	}
	await second.body?.cancel()
	return null
}

// The session and the model in the keys are the client's strings, so every map is bounded.
function remember<V>(map: Map<string, V>, key: string, value: V) {
	map.delete(key)
	map.set(key, value)
	const oldest = map.keys().next().value
	if (map.size > MAX_PINS && oldest !== undefined) {
		map.delete(oldest)
	}
}

// Copied by name: fetch already decoded the body, so the upstream's content-encoding would be a lie.
function relayHeaders(from: Headers): Headers {
	const headers = new Headers({ 'cache-control': 'no-store' })
	for (const [name, value] of from) {
		if (
			['content-type', 'request-id', 'x-request-id', 'retry-after'].includes(name) ||
			name.startsWith('anthropic-ratelimit-') ||
			name.startsWith('x-codex-')
		) {
			headers.set(name, value)
		}
	}
	return headers
}

type ReplyUsage = NonNullable<ReturnType<typeof messageUsage>>

/** Hands the provider's reply to the client in the dialect it asked for and books what it cost once the body has passed. */
async function relay(
	res: Response,
	call: PoolCall,
	poolWindows: Record<string, string>,
	signal: AbortSignal,
	onMessage: (messageId: string) => void,
	bookUsage: (usage: ReplyUsage) => Promise<unknown>,
): Promise<Response> {
	const headers = relayHeaders(res.headers)
	for (const [name, value] of Object.entries(poolWindows)) {
		headers.set(name, value)
	}
	if (!res.ok || !res.body) {
		return new Response(res.body, { headers, status: res.status })
	}
	const book = (usage: ReplyUsage | null) => {
		if (usage) {
			bookUsage(usage).catch(error => console.error('pool: usage not booked', error))
		} else {
			console.warn(`pool: ${call.provider} reply ended without usable usage`)
		}
	}
	const messages = call.provider === 'claude'

	if (!res.headers.get('content-type')?.startsWith('text/event-stream')) {
		const json: unknown = await res.json()
		const usage = messages ? messageUsage(json) : responseUsage(json)
		if (usage) {
			onMessage(usage.messageId)
		}
		book(usage)
		const body = call.reply === 'chat' ? (messages ? chatFromMessage(json) : chatFromResponse(json)) : json
		return Response.json(body, { headers, status: res.status })
	}

	if (!call.clientStreams) {
		// Codex and Grok only stream: a client that asked for one body gets the closing event's response.
		const reader = createResponsesReader()
		reader.push(new Uint8Array(await res.arrayBuffer()))
		book(reader.result())
		const final = reader.response()
		if (!final) {
			return apiError(502, 'api_error', `${call.provider} closed the stream without a response.`)
		}
		headers.set('content-type', 'application/json')
		return Response.json(call.reply === 'chat' ? chatFromResponse(final) : final, { headers })
	}

	// A client goes on with a thread as soon as it reads the reply's end, so its account is known from the first event.
	const usage = messages ? createUsageReader(onMessage) : createResponsesReader()
	const chat = call.reply === 'chat' ? createChatStream(messages ? 'messages' : 'responses') : null
	if (chat) {
		headers.set('content-type', 'text/event-stream')
	}
	const encoder = new TextEncoder()
	const upstream = res.body.getReader()
	const startedAt = Date.now()
	const interrupted = (reason: 'client_disconnect' | 'upstream_error' | 'upstream_eof') => {
		console.warn('pool: interrupted stream', {
			provider: call.provider,
			reason,
			requestId: headers.get('request-id') ?? headers.get('x-request-id'),
			terminalEvent: usage.terminalEvent(),
			elapsedMs: Date.now() - startedAt,
		})
	}
	let closing: Promise<void> | undefined
	let onAbort: () => void
	// `cut`: the client left before the closing event, so the reader's estimate stands in for the total.
	const finish = (cut = false) => {
		signal.removeEventListener('abort', onAbort)
		book(cut ? usage.partial() : usage.result())
	}
	// The runtime may signal a disconnect, cancel the stream, or do both.
	// Only one path reads the tail and books it, even with a pull in flight.
	const close = (reason: unknown) => {
		signal.removeEventListener('abort', onAbort)
		if (closing) {
			return closing
		}
		if (!usage.terminalEvent()) {
			interrupted('client_disconnect')
		}
		closing = readClosing(upstream, usage.push).finally(async () => {
			finish(true)
			await upstream.cancel(reason).catch(() => null)
		})
		return closing
	}
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			onAbort = () => {
				controller.close()
				void close(signal.reason)
			}
			if (signal.aborted) {
				onAbort()
			} else {
				signal.addEventListener('abort', onAbort, { once: true })
			}
		},
		cancel: close,
		async pull(controller) {
			const chunk = await upstream.read().catch((error: unknown) => {
				if (!closing) {
					interrupted('upstream_error')
					finish()
				}
				throw error
			})
			if (!chunk.done) {
				usage.push(chunk.value)
			}
			if (closing) {
				return
			}
			if (chunk.done) {
				if (!usage.terminalEvent()) {
					interrupted('upstream_eof')
				}
				finish()
				if (chat) {
					controller.enqueue(encoder.encode(chat.end()))
				}
				controller.close()
				return
			}
			controller.enqueue(chat ? encoder.encode(chat.push(chunk.value)) : chunk.value)
		},
	})
	return new Response(body, { headers, status: res.status })
}

const CLOSING_GRACE_MS = 2000

/**
 * Reads on for a moment after the client left. The closing event carries the usage (all of it for
 * Codex and Grok, the output side for Claude), so a client that hangs up after the last word and
 * before that event would book nothing for a reply it received whole. Bounded: a reply stopped
 * midway costs the subscription at most this much more generation.
 */
export async function readClosing(
	upstream: ReadableStreamDefaultReader<Uint8Array>,
	push: (chunk: Uint8Array) => void,
	graceMs = CLOSING_GRACE_MS,
): Promise<void> {
	const deadline = Date.now() + graceMs
	while (Date.now() < deadline) {
		let timer: ReturnType<typeof setTimeout> | undefined
		const late = new Promise<null>(resolve => {
			timer = setTimeout(resolve, Math.max(0, deadline - Date.now()), null)
		})
		const chunk = await Promise.race([upstream.read(), late]).catch(() => null)
		clearTimeout(timer)
		if (!chunk || chunk.done) {
			return
		}
		push(chunk.value)
	}
}

/** Stores the windows a reply's headers report, the way a collector's limits post does. Not awaited: the client waits on the reply. */
function recordReading(account: PoolAccount, device: Device, headers: Headers) {
	const reading = readingOf(account.provider, headers)
	if (!reading || (reading.fiveHourPct === null && reading.sevenDayPct === null)) {
		return
	}
	const now = new Date()
	Promise.all([
		storeReading(account, reading, now),
		db.update(devices).set({ lastSeenAt: now }).where(eq(devices.id, device.id)),
		// The device holds a budget slice on every account it runs on (withAccountIds).
		db
			.insert(deviceAccounts)
			.values({ claudeAccountId: account.id, deviceId: device.id, seenAt: now })
			.onConflictDoUpdate({
				set: { seenAt: now },
				target: [deviceAccounts.deviceId, deviceAccounts.claudeAccountId],
			}),
	]).catch(error => console.error('pool: limits reading not stored', error))
}

type Reading = NonNullable<ReturnType<typeof readingOf>>

/** Stores one account's windows the way a collector's limits post does. */
async function storeReading(
	account: PoolAccount,
	reading: Reading & { modelLimits?: StoredModelLimit[]; noFiveHourWindow?: boolean },
	now: Date,
) {
	const windows = reportedWindows(reading)
	// Same keep-last-good rule as the collector's post: an empty set must not wipe the stored caps.
	const modelLimits = reading.modelLimits?.length ? reading.modelLimits : null
	await Promise.all([
		db
			.update(claudeAccounts)
			.set({
				...windows,
				...(reading.noFiveHourWindow && endedFiveHour),
				...(modelLimits && { modelLimits }),
				limitSource: 'sub',
				limitsReportedAt: now,
				updatedAt: now,
			})
			.where(eq(claudeAccounts.id, account.id)),
		recordLimitSample(account, '5h', reading.fiveHourPct, windows.fiveHourResetsAt ?? null),
		recordLimitSample(account, '7d', reading.sevenDayPct, windows.sevenDayResetsAt ?? null),
		recordLimitChangePoint(account, '5h', reading.fiveHourPct, now, windows.fiveHourResetsAt ?? null),
		recordLimitChangePoint(account, '7d', reading.sevenDayPct, now, windows.sevenDayResetsAt ?? null),
		...(modelLimits ?? []).map(m =>
			recordLimitChangePoint(
				account,
				m.window,
				m.pct,
				now,
				m.resetsAt === null ? null : new Date(m.resetsAt),
				m.model,
			),
		),
		recalibrateAccount(account, now),
		freezeClosedWindows(account, now),
	])
}

const READING_MAX_AGE_MS = 60_000
// Pool reply headers refresh limitsReportedAt but omit per-model caps.
const oauthReads = new Map<string, { nextAt: number; backoffMs: number }>()

/**
 * Reads each pooled Claude account's windows from oauth/usage, the endpoint the collector reads.
 * Replies through the pool are not the only traffic on an account, so their headers alone go stale.
 */
export async function refreshPoolReadings(userId: string) {
	const accounts = await poolAccounts(userId, 'claude')
	const now = Date.now()
	await Promise.all(
		accounts.map(async account => {
			const previous = oauthReads.get(account.id)
			if (previous && now < previous.nextAt) {
				return
			}
			// Reserve before awaiting the token so simultaneous dashboard and guard reads share the cooldown.
			const state = { nextAt: now + READING_MAX_AGE_MS, backoffMs: previous?.backoffMs ?? READING_MAX_AGE_MS }
			oauthReads.set(account.id, state)
			try {
				const reading = await readOauthUsage(account, state)
				if (reading) {
					await storeReading(account, reading, new Date(now))
				}
			} catch (error) {
				// Keep the last stored reading available to the guard and dashboard.
				console.error('pool: oauth/usage reading failed', error)
			}
		}),
	)
}

async function readOauthUsage(account: PoolAccount, state: { nextAt: number; backoffMs: number }) {
	const token = await poolAccessToken(account)
	if (!token) {
		return null
	}
	const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
		headers: { 'anthropic-beta': 'oauth-2025-04-20', authorization: `Bearer ${token}` },
		signal: AbortSignal.timeout(5000),
	})
	if (res.status === 429) {
		const now = Date.now()
		const retry = res.headers.get('retry-after') ?? ''
		const retryAt = /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry)
		state.backoffMs = Math.min(state.backoffMs * 2, 15 * 60_000)
		state.nextAt = Math.max(now + state.backoffMs, Number.isFinite(retryAt) ? retryAt : 0)
		console.warn('pool: oauth/usage HTTP 429', { retryInMs: state.nextAt - now })
		await res.body?.cancel()
		return null
	}
	if (!res.ok) {
		throw new Error(`oauth/usage HTTP ${res.status}`)
	}
	const reading = oauthUsageReading(await res.json())
	state.backoffMs = READING_MAX_AGE_MS
	return reading.fiveHourPct === null && reading.sevenDayPct === null ? null : reading
}
