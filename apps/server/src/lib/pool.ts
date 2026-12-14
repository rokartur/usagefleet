import { randomUUID } from 'node:crypto'
import { reportedWindows } from '@usagefleet/shared/usage/limits'
import {
	createUsageReader,
	headerReading,
	limitedUntil,
	messageUsage,
	poolHeaders,
	poolOrder,
	withIdentity,
} from '@usagefleet/shared/usage/pool'
import { type } from 'arktype'
import { and, eq, isNotNull } from 'drizzle-orm'
import { db } from '../db'
import { claudeAccounts, deviceAccounts, devices, usageEvents, userSettings } from '../db/schema'
import type { Device } from '../db/schema'
import { poolAccessToken } from './claude-oauth'
import { freezeClosedWindows, recalibrateAccount, recordLimitChangePoint, recordLimitSample } from './data'
import { authenticateDevice } from './device-auth'
import { deviceWithinLimit, overDeviceLimit } from './device-limit'

const ANTHROPIC_API = 'https://api.anthropic.com'
// Anthropic serves a subscription token only to a request that looks like Claude Code's.
const CLAUDE_CODE_HEADERS = {
	'anthropic-dangerous-direct-browser-access': 'true',
	'user-agent': 'claude-cli/2.1.321',
	'x-app': 'cli',
}
const OAUTH_BETAS = 'claude-code-20250219,oauth-2025-04-20'

/** The part of a Messages request the pool reads; every other field passes through to Anthropic. */
export const MessagesBody = type({
	model: '0 < string <= 200',
	'system?': type('string').or(type('object').array()),
})

type PoolAccount = typeof claudeAccounts.$inferSelect & { oauthSealed: string }

// In-process like the rate limits: one `web` instance holds every session's pin.
const MAX_PINS = 10_000
/** Session key to the account its prompt cache lives on, least recently used first. */
const pinned = new Map<string, string>()
/** Account id to the unix ms until which Anthropic refuses it. */
const limited = new Map<string, number>()

/** An Anthropic-shaped error, which is what a Messages client parses. */
const apiError = (status: number, kind: string, message: string, headers?: HeadersInit) =>
	Response.json({ error: { message, type: kind }, type: 'error' }, { headers, status })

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
	return { device }
}

/** The rows carry the sealed tokens: never return one to the browser. */
export async function poolAccounts(userId: string): Promise<PoolAccount[]> {
	const rows = await db
		.select()
		.from(claudeAccounts)
		.where(and(eq(claudeAccounts.userId, userId), isNotNull(claudeAccounts.oauthSealed)))
	return rows.flatMap(row => (row.oauthSealed === null ? [] : [{ ...row, oauthSealed: row.oauthSealed }]))
}

/** Runs one Messages request on the pool: the session's account first, the next one when Anthropic answers 429. */
export async function sendPoolMessages(
	device: Device,
	req: Request,
	body: typeof MessagesBody.infer,
): Promise<Response> {
	const accounts = await poolAccounts(device.userId)
	if (accounts.length === 0) {
		return apiError(400, 'invalid_request_error', 'No Claude account is connected to the pool.')
	}
	const sessionId = req.headers.get('x-session-id')?.slice(0, 200) ?? null
	const sessionKey = `${device.id}:${sessionId ?? ''}`
	const now = Date.now()
	const open = accounts.filter(account => (limited.get(account.id) ?? 0) <= now)
	const payload = JSON.stringify(withIdentity(body))

	let refused: Response | null = null
	for (const account of poolOrder(open, pinned.get(sessionKey), new Date(now))) {
		const res = await askAccount(account, `${ANTHROPIC_API}/v1/messages`, req, payload)
		if (!res) {
			continue
		}
		if (res.status === 429) {
			limited.set(account.id, limitedUntil(res.headers, Date.now()))
			recordReading(account, device, res.headers)
			refused = new Response(await res.text(), { headers: relayHeaders(res.headers), status: 429 })
			continue
		}
		pin(sessionKey, account.id)
		recordReading(account, device, res.headers)
		const served = { ...account, ...reportedWindows(headerReading(res.headers)) }
		const windows = poolHeaders(
			accounts.map(a => (a.id === account.id ? served : a)),
			new Date(),
		)
		return relay(res, windows, usage =>
			db
				.insert(usageEvents)
				.values({
					...usage,
					claudeAccountId: account.id,
					deviceId: device.id,
					groupId: device.groupId,
					id: randomUUID(),
					requestId: res.headers.get('request-id'),
					sessionId,
					source: 'agent',
					ts: new Date(),
					userId: device.userId,
					uuid: `pool:${usage.messageId}`,
				})
				.onConflictDoNothing({ target: [usageEvents.userId, usageEvents.uuid] }),
		)
	}
	return refused ?? apiError(429, 'rate_limit_error', 'Every Claude account of the pool is out of its limit.')
}

/** Anthropic's model list as the pool's first usable account sees it. */
export async function listPoolModels(device: Device, req: Request): Promise<Response> {
	for (const account of await poolAccounts(device.userId)) {
		const res = await askAccount(account, `${ANTHROPIC_API}/v1/models?limit=1000`, req)
		if (res) {
			return new Response(res.body, { headers: relayHeaders(res.headers), status: res.status })
		}
	}
	return apiError(400, 'invalid_request_error', 'No Claude account is connected to the pool.')
}

/** Anthropic's answer on one account, after one token refresh when it answers 401; null when the account cannot serve. */
async function askAccount(account: PoolAccount, url: string, req: Request, payload?: string): Promise<Response | null> {
	const ask = (token: string) =>
		fetch(url, {
			body: payload,
			headers: {
				...CLAUDE_CODE_HEADERS,
				'anthropic-beta': [OAUTH_BETAS, req.headers.get('anthropic-beta')?.slice(0, 1000)]
					.filter(Boolean)
					.join(','),
				'anthropic-version': req.headers.get('anthropic-version')?.slice(0, 20) ?? '2023-06-01',
				authorization: `Bearer ${token}`,
				'content-type': 'application/json',
			},
			method: payload === undefined ? 'GET' : 'POST',
			signal: req.signal,
		})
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

function pin(sessionKey: string, accountId: string) {
	pinned.delete(sessionKey)
	pinned.set(sessionKey, accountId)
	const oldest = pinned.keys().next().value
	if (pinned.size > MAX_PINS && oldest !== undefined) {
		pinned.delete(oldest)
	}
}

// Copied by name: fetch already decoded the body, so Anthropic's content-encoding would be a lie.
function relayHeaders(from: Headers): Headers {
	const headers = new Headers({ 'cache-control': 'no-store' })
	for (const [name, value] of from) {
		if (['content-type', 'request-id', 'retry-after'].includes(name) || name.startsWith('anthropic-ratelimit-')) {
			headers.set(name, value)
		}
	}
	return headers
}

type ReplyUsage = NonNullable<ReturnType<typeof messageUsage>>

/** Hands Anthropic's reply to the client under the pool's windows and books what it cost once the body has passed. */
async function relay(
	res: Response,
	poolWindows: Record<string, string>,
	bookUsage: (usage: ReplyUsage) => Promise<unknown>,
): Promise<Response> {
	const headers = relayHeaders(res.headers)
	// The client sees one provider: the serving account's windows give way to the pool's.
	for (const [name, value] of Object.entries(poolWindows)) {
		headers.set(name, value)
	}
	const init = { headers, status: res.status }
	if (!res.ok || !res.body) {
		return new Response(res.body, init)
	}
	const book = (usage: ReplyUsage | null) => {
		if (usage) {
			bookUsage(usage).catch(error => console.error('pool: usage not booked', error))
		}
	}
	if (!res.headers.get('content-type')?.startsWith('text/event-stream')) {
		const text = await res.text()
		book(messageUsage(JSON.parse(text)))
		return new Response(text, init)
	}
	const usage = createUsageReader()
	const upstream = res.body.getReader()
	const body = new ReadableStream<Uint8Array>({
		// A client that hangs up mid-reply still pays for what Anthropic generated.
		async cancel(reason) {
			book(usage.result())
			await upstream.cancel(reason)
		},
		async pull(controller) {
			const chunk = await upstream.read().catch((error: unknown) => {
				book(usage.result())
				throw error
			})
			if (chunk.done) {
				book(usage.result())
				controller.close()
				return
			}
			usage.push(chunk.value)
			controller.enqueue(chunk.value)
		},
	})
	return new Response(body, init)
}

/** Stores the windows a reply's headers report, the way a collector's limits post does. Not awaited: the client waits on the reply. */
function recordReading(account: PoolAccount, device: Device, headers: Headers) {
	const reading = headerReading(headers)
	if (reading.fiveHourPct === null && reading.sevenDayPct === null) {
		return
	}
	const now = new Date()
	const windows = reportedWindows(reading)
	Promise.all([
		db
			.update(claudeAccounts)
			.set({ ...windows, limitSource: 'sub', limitsReportedAt: now, updatedAt: now })
			.where(eq(claudeAccounts.id, account.id)),
		recordLimitSample(account, '5h', reading.fiveHourPct, windows.fiveHourResetsAt ?? null),
		recordLimitSample(account, '7d', reading.sevenDayPct, windows.sevenDayResetsAt ?? null),
		recordLimitChangePoint(account, '5h', reading.fiveHourPct, now, windows.fiveHourResetsAt ?? null),
		recordLimitChangePoint(account, '7d', reading.sevenDayPct, now, windows.sevenDayResetsAt ?? null),
		db.update(devices).set({ lastSeenAt: now }).where(eq(devices.id, device.id)),
		// The device holds a budget slice on every account it runs on (withAccountIds).
		db
			.insert(deviceAccounts)
			.values({ claudeAccountId: account.id, deviceId: device.id, seenAt: now })
			.onConflictDoUpdate({
				set: { seenAt: now },
				target: [deviceAccounts.deviceId, deviceAccounts.claudeAccountId],
			}),
		recalibrateAccount(account, now),
		freezeClosedWindows(account, now),
	]).catch(error => console.error('pool: limits reading not stored', error))
}
