// Times the app's own query functions against one seeded cell.
// LT_DIM=<dimension> LT_SCALE=<n> LT_PHASE=before|after bunx vitest run -c loadtest/vitest.config.ts
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import postgres from 'postgres'
import { expect, test, vi } from 'vitest'
import { cellDb, cellUrl } from './cells'

const dimension = process.env.LT_DIM ?? 'baseline'
const scale = Number(process.env.LT_SCALE ?? 1)
const phase = process.env.LT_PHASE ?? 'before'
const only = process.env.LT_ONLY?.split(',')
const WARMUP = 3
const TIMEOUT_MS = 30_000
const RUNS = Number(process.env.LT_RUNS ?? 30)
const results = new URL('results/', import.meta.url).pathname
const planDir = `${results}plans/${phase}/${cellDb(dimension, scale)}`

process.env.DATABASE_URL = cellUrl(dimension, scale)
process.env.VAPID_PUBLIC_KEY = 'lt'
process.env.VAPID_PRIVATE_KEY = 'lt'
process.env.VAPID_SUBJECT = 'mailto:lt@lt.test'

// Every call must miss the in-process caches, or run 2..30 would time a Map lookup.
vi.mock(import('@/lib/promise-cache'), () => ({
	createPromiseCache: <K, V>(_ttl: number, load: (key: K) => Promise<V>) =>
		Object.assign((key: K) => load(key), { size: () => 0 }),
}))
vi.mock(import('@/lib/rate-limit'), async original => ({
	...(await original()),
	budgetExhausted: () => false,
	rateLimit: () => ({ ok: true, retryAfter: 0 }),
}))
vi.mock(import('web-push'), () => ({ sendNotification: async () => ({ body: '', headers: {}, statusCode: 201 }) }))
// The limits POST fires these unawaited; they are timed as their own job cases instead.
vi.mock(import('@/lib/data'), async original => ({
	...(await original()),
	freezeClosedWindows: async () => {},
	recalibrateAccount: async () => {},
}))
// No network in a bench: the price list falls back to the built-in tiers on every run alike.
const realFetch = globalThis.fetch
globalThis.fetch = Object.assign(
	async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
		String(input).includes('litellm') ? new Response('', { status: 503 }) : realFetch(input, init),
	realFetch,
)

const USER = 'user_0'
const ACCOUNT = 'ca_0_0'
const TOKEN = 'lt-token-0-0'
const admin = postgres(cellUrl(dimension, scale), { max: 1, onnotice: () => {} })

interface Case {
	name: string
	before?: () => Promise<unknown>
	run: () => Promise<number | undefined>
}

const deviceRequest = (method: string, path: string, body?: unknown) =>
	new Request(`http://lt.test${path}`, {
		body: body === undefined ? undefined : JSON.stringify(body),
		headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
		method,
	})

async function cases(): Promise<Case[]> {
	const data = await import('@/lib/data')
	const { forgetAllClosedUsage } = await import('@/lib/closed-usage')
	const reset = await import('@/lib/reset-push')
	const limitsRoute = await import('@/modules/v1/limits')
	const usageRoute = await import('@/modules/v1/usage')
	const fiveResets = new Date(Date.now() + 3 * 3_600_000).toISOString()
	const weekResets = new Date(Date.now() + 3 * 86_400_000).toISOString()
	let pct = 0
	let actualData: typeof data | undefined
	const accountRow = async () =>
		(
			await admin`SELECT id, user_id AS "userId", ext_id AS "extId" FROM claude_account WHERE id = ${ACCOUNT}`
		)[0] as {
			id: string
			userId: string
			extId: string
		}

	const pastWindows = async () => {
		const views = await data.listAccountViews(USER)
		const windows = await data.getWindowHistories(USER, views, new Date())
		return windows.reduce((n, w) => n + w.sessions.length + w.weeks.length, 0)
	}
	// The first read after a restart, a regroup or an idle hour: nothing is held in memory yet.
	const cold = async () => forgetAllClosedUsage(USER)

	return [
		{
			name: 'guard GET /api/v1/limits',
			run: async () => {
				const res = await limitsRoute.GET(deviceRequest('GET', '/api/v1/limits'))
				expect(res.status).toBe(200)
				return 1
			},
		},
		{
			name: 'report POST /api/v1/limits',
			run: async () => {
				pct = (pct + 0.5) % 100
				const res = await limitsRoute.POST(
					deviceRequest('POST', '/api/v1/limits', {
						account: { email: 'acct0@lt.test', extId: 'ext_0_0' },
						fiveHourPct: pct,
						fiveHourResetsAt: fiveResets,
						sevenDayPct: pct / 2,
						sevenDayResetsAt: weekResets,
						source: 'sub',
					}),
				)
				expect(res.status).toBe(200)
				return 1
			},
		},
		{
			name: 'ingest POST /api/v1/usage (100 records)',
			run: async () => {
				const at = new Date(Date.now() - 60_000).toISOString()
				const records = Array.from({ length: 100 }, () => ({
					cacheCreationTokens: 1000,
					cacheReadTokens: 20_000,
					cwd: '/Users/developer/Developer/clients/project-1',
					inputTokens: 10,
					messageId: `msg_lt_${randomUUID()}`,
					model: 'claude-opus-5-5',
					outputTokens: 300,
					requestId: `req_lt_${randomUUID()}`,
					timestamp: at,
					uuid: randomUUID(),
				}))
				const res = await usageRoute.POST(
					deviceRequest('POST', '/api/v1/usage', { accountExtId: 'ext_0_0', records, sentAt: at }),
				)
				expect(res.status).toBe(200)
				return records.length
			},
		},
		{
			name: 'dashboard getDashboardOverview',
			run: async () => {
				const o = await data.getDashboardOverview(USER)
				return o.accounts.length + o.history.rows.length
			},
		},
		{
			name: 'getLiveDashboards',
			run: async () => (await data.getLiveDashboards(USER)).reduce((n, d) => n + d.groups.length, 0),
		},
		{ name: 'getHistory', run: async () => (await data.getHistory(USER)).rows.length },
		{ name: 'getWindowHistory (all accounts)', run: pastWindows },
		{ before: cold, name: 'cold getLiveDashboards', run: async () => (await data.getLiveDashboards(USER)).length },
		{ before: cold, name: 'cold getHistory', run: async () => (await data.getHistory(USER)).rows.length },
		{ before: cold, name: 'cold getWindowHistory (all accounts)', run: pastWindows },
		{ name: 'listAccountViews', run: async () => (await data.listAccountViews(USER)).length },
		{ name: 'listDevices', run: async () => (await data.listDevices(USER)).length },
		{ name: 'listGroups', run: async () => (await data.listGroups(USER)).length },
		{
			// The fit throttles itself per account in a module-level Map, so each run gets a fresh module,
			// and with it an empty closed-usage.ts: this times the cold read.
			before: async () => {
				vi.resetModules()
				actualData = await vi.importActual<typeof data>('@/lib/data')
			},
			name: 'job recalibrateAccount',
			run: async () => {
				await actualData?.recalibrateAccount({ ...(await accountRow()), calibration: null })
				return 1
			},
		},
		{
			before: async () => {
				actualData ??= await vi.importActual<typeof data>('@/lib/data')
				await admin`UPDATE limit_sample SET split = NULL WHERE claude_account_id = ${ACCOUNT} AND window_start > now() - interval '8 days'`
			},
			name: 'job freezeClosedWindows',
			run: async () => {
				await actualData?.freezeClosedWindows({ ...(await accountRow()), calibration: null })
				return 1
			},
		},
		{
			before: async () => {
				await admin`UPDATE limit_sample SET reset_notified_at = NULL WHERE window_start > now() - interval '8 days'`
			},
			name: 'job sendDueResetPushes',
			run: async () => {
				await reset.sendDueResetPushes(new Date())
				return 1
			},
		},
	]
}

// A case is many statements, each under the app's own 15 s statement_timeout, so the 30 s
// ceiling is enforced on the whole call: past it, its backends are killed until it settles.
async function withinWallClock<T>(work: Promise<T>): Promise<T> {
	const state = { settled: false }
	const done = work
		.catch(() => null)
		.then(() => {
			state.settled = true
			return null
		})
	let timer: ReturnType<typeof setTimeout> | undefined
	await Promise.race([
		done,
		new Promise(resolve => {
			timer = setTimeout(resolve, TIMEOUT_MS)
		}),
	])
	clearTimeout(timer)
	if (state.settled) {
		return work
	}
	while (!state.settled) {
		await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`
		await new Promise(resolve => {
			setTimeout(resolve, 200)
		})
	}
	throw Object.assign(new Error('wall clock timeout'), { code: '57014' })
}

function record(sample: { query: string; ms?: number; error?: string; rows?: number }) {
	appendFileSync(`${results}samples.jsonl`, `${JSON.stringify({ dimension, phase, scale, ...sample })}\n`)
}

async function logOffset() {
	const [row] =
		await admin`SELECT pg_current_logfile('jsonlog') AS file, (pg_stat_file(pg_current_logfile('jsonlog'))).size AS size`
	return { file: row.file as string, size: Number(row.size) }
}

async function setAutoExplain(on: boolean) {
	await admin.unsafe(
		on ? `ALTER SYSTEM SET auto_explain.log_min_duration = 0` : `ALTER SYSTEM RESET auto_explain.log_min_duration`,
	)
	await admin`SELECT pg_reload_conf()`
	await new Promise(resolve => {
		setTimeout(resolve, 300)
	})
}

// One run with auto_explain on: every statement the case sends, nested ones included, with its plan.
async function savePlans(c: Case) {
	await c.before?.()
	const from = await logOffset()
	await setAutoExplain(true)
	try {
		await c.run()
	} finally {
		await setAutoExplain(false)
	}
	const to = await logOffset()
	// The collector rotates the log mid-case on long runs: then read the old file's tail plus the new file.
	const [{ text }] =
		to.file === from.file
			? await admin`SELECT pg_read_file(${from.file}, ${from.size}, ${to.size - from.size}) AS text`
			: await admin`SELECT pg_read_file(${from.file}, ${from.size}, (pg_stat_file(${from.file})).size - ${from.size}) || pg_read_file(${to.file}, 0, ${to.size}) AS text`
	const db = cellDb(dimension, scale)
	const plans = String(text)
		.split('\n')
		.filter(line => line.startsWith('{'))
		.map(line => JSON.parse(line) as { dbname?: string; message?: string })
		.filter(entry => entry.dbname === db && entry.message?.startsWith('duration:'))
		.map(entry => entry.message)
	writeFileSync(`${planDir}/${c.name.replaceAll(/[^a-zA-Z0-9]+/g, '_')}.txt`, plans.join('\n\n'))
}

test(`bench ${phase} ${dimension} x${scale}`, async () => {
	mkdirSync(planDir, { recursive: true })
	await admin`UPDATE claude_account SET five_hour_resets_at = now() + interval '3 hours',
		seven_day_resets_at = now() + interval '3 days', limits_reported_at = now()`
	// A timeout is a measurement; any other error is a broken case or harness.
	const errors: string[] = []
	for (const c of await cases()) {
		if (only && !only.includes(c.name)) {
			continue
		}
		let failed = false
		let spent = 0
		// A slow case stops at 5 timed runs once it has spent a minute: enough for a median at 10x scale.
		for (let i = 0; i < WARMUP + RUNS && !failed && !(i >= WARMUP + 5 && spent > 60_000); i++) {
			await c.before?.()
			const t = performance.now()
			try {
				const rows = await withinWallClock(c.run())
				const ms = performance.now() - t
				spent += ms
				if (i === 0) {
					console.log(`${c.name}: ${rows} rows`)
				}
				if (i >= WARMUP) {
					record({ ms, query: c.name, rows })
				}
			} catch (error) {
				// Drizzle wraps the driver's error: the Postgres code sits on its cause.
				const { code, cause } = error as { code?: string; cause?: { code?: string; message?: string } }
				const timedOut = code === '57014' || cause?.code === '57014'
				record({
					error: timedOut ? 'timeout' : `${cause?.code ?? ''} ${cause?.message ?? String(error)}`,
					query: c.name,
				})
				console.log(`${c.name}: ${cause?.code ?? ''} ${cause?.message ?? String(error)}`)
				if (!timedOut) {
					errors.push(c.name)
				}
				failed = true
			}
		}
		if (!failed) {
			await savePlans(c)
		}
	}
	await admin.end()
	expect(errors).toStrictEqual([])
})
