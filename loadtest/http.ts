// Runs a fleet's traffic against a real server process on one seeded cell and prints latency per route.
// The bench times one call at a time; this shows what callers wait when one of them blocks the event loop.
// Usage: bun loadtest/http.ts <dimension> <scale> [seconds]   LT_SRC=<tree>/apps/server/src for another tree
import { createHmac, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import postgres from 'postgres'
import { cellUrl } from './cells'

const [dimension = 'baseline', scaleArg = '1', secondsArg = '60'] = process.argv.slice(2)
const PORT = 3999
const SECRET = 'loadtest-secret-loadtest-secret-0'
const TABS = 10
const DEVICES = 13
const url = `http://127.0.0.1:${PORT}`
const src = process.env.LT_SRC ?? fileURLToPath(new URL('../apps/server/src', import.meta.url))
const DATABASE_URL = cellUrl(dimension, Number(scaleArg))

const sql = postgres(DATABASE_URL, { max: 1 })
await sql`UPDATE claude_account SET five_hour_resets_at = now() + interval '3 hours',
	seven_day_resets_at = now() + interval '3 days', limits_reported_at = now()`
await sql`UPDATE session SET expires_at = now() + interval '7 days'`
const [session] = await sql`SELECT token FROM session WHERE user_id = 'user_0' LIMIT 1`
const devices =
	await sql`SELECT split_part(id, '_', 3) AS n FROM devices WHERE user_id = 'user_0' AND NOT revoked LIMIT ${DEVICES}`
await sql.end()

const server = Bun.spawn(['bun', `${src}/index.ts`], {
	env: { ...process.env, BETTER_AUTH_SECRET: SECRET, DATABASE_URL, HOST: '127.0.0.1', PORT: String(PORT) },
	stderr: 'inherit',
	stdout: 'ignore',
})
while (!(await answers('/api/health', {}))) {
	await Bun.sleep(100)
}

const signature = createHmac('sha256', SECRET).update(session.token).digest('base64')
const tab = {
	cookie: `better-auth.session_token=${encodeURIComponent(`${session.token}.${signature}`)}`,
	accept: 'application/x-plain+json, */*',
	'sec-fetch-site': 'same-origin',
}
const samples = new Map<string, number[]>()
const failures = new Map<string, number>()
const until = Date.now() + Number(secondsArg) * 1000

async function answers(path: string, init: RequestInit) {
	try {
		const res = await fetch(url + path, init)
		await res.arrayBuffer()
		return res.ok
	} catch {
		return false
	}
}

async function call(name: string, path: string, init: RequestInit) {
	const started = performance.now()
	const ok = await answers(path, init)
	samples.set(name, [...(samples.get(name) ?? []), performance.now() - started])
	if (!ok) {
		failures.set(name, (failures.get(name) ?? 0) + 1)
	}
}

/** One caller: a call, then the pause its client makes. Starts spread over the first interval. */
async function every(ms: number, run: () => Promise<unknown>) {
	await Bun.sleep(Math.random() * ms)
	while (Date.now() < until) {
		await run()
		await Bun.sleep(ms)
	}
}

function ingest(headers: Record<string, string>) {
	const sentAt = new Date().toISOString()
	const records = Array.from({ length: 20 }, () => ({
		cacheCreationTokens: 1000,
		cacheReadTokens: 20_000,
		inputTokens: 10,
		messageId: `msg_lt_${randomUUID()}`,
		model: 'claude-opus-5-5',
		outputTokens: 300,
		requestId: `req_lt_${randomUUID()}`,
		timestamp: sentAt,
		uuid: randomUUID(),
	}))
	return call('ingest', '/api/v1/usage', { body: JSON.stringify({ records, sentAt }), headers, method: 'POST' })
}

await Promise.all([
	...Array.from({ length: TABS }, () => every(5000, () => call('live poll', '/api/dashboard', { headers: tab }))),
	...Array.from({ length: TABS }, () =>
		every(20_000, () => call('history', '/api/web/dashboard/history', { headers: tab })),
	),
	...Array.from({ length: TABS }, () =>
		every(20_000, () => call('windows', '/api/web/dashboard/windows', { headers: tab })),
	),
	...devices.flatMap(({ n }) => {
		const headers = { authorization: `Bearer lt-token-0-${n}`, 'content-type': 'application/json' }
		return [every(2000, () => call('guard', '/api/v1/limits', { headers })), every(15_000, () => ingest(headers))]
	}),
	every(500, () => call('health (no database)', '/api/health', {})),
])
server.kill()

const at = (sorted: number[], q: number) =>
	Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))])
console.table(
	[...samples].map(([route, ms]) => {
		const sorted = ms.toSorted((a, b) => a - b)
		return {
			calls: ms.length,
			failed: failures.get(route) ?? 0,
			max: at(sorted, 1),
			p50: at(sorted, 0.5),
			p95: at(sorted, 0.95),
			route,
		}
	}),
)
