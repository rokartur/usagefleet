import { Elysia } from 'elysia'
import { seedAdmins } from './lib/accounts'
import { auth } from './lib/auth'
import { oversizedWebBody, withoutForgedIp } from './lib/rate-limit'
import { sendDueResetPushes } from './lib/reset-push'
import { assertSameOrigin } from './lib/web-module'
import { adminWebRoutes } from './modules/admin'
import * as dashboard from './modules/dashboard'
import { spaRoutes } from './modules/spa'
import * as limits from './modules/v1/limits'
import * as poolChatCompletions from './modules/v1/pool-chat-completions'
import * as poolMessages from './modules/v1/pool-messages'
import * as poolModels from './modules/v1/pool-models'
import * as poolResponses from './modules/v1/pool-responses'
import * as usage from './modules/v1/usage'
import { publicWebRoutes, userWebRoutes } from './modules/web'

/** Every handler here reads the raw request itself (better-auth, the capped
 *  collector bodies), so Elysia must not consume the body first. */
const RAW = { parse: 'none' } as const

const app = new Elysia()
	.onRequest(({ request }) => oversizedWebBody(request))
	.onError('global', ({ error }) => {
		const status = statusOf(error)
		if (status >= 500) {
			console.error(error)
		}
		// A 4xx message was written for the user (httpError); a 5xx one can carry SQL or upstream detail.
		const message = status < 500 && error instanceof Error ? error.message : 'Internal error'
		return Response.json({ error: message }, { status, headers: { 'cache-control': 'no-store' } })
	})
	// Everything better-auth owns: /api/auth/sign-in, /sign-up, /sign-out.
	.all('/api/auth/*', RAW, ({ request, server }) => {
		// better-auth checks the origin of a sign-in by email and not of one by username, and a sign-in
		// another site can submit signs the visitor into an account of that site's choosing.
		if (request.method !== 'GET') {
			assertSameOrigin(request)
		}
		return auth.handler(withoutForgedIp(request, server?.requestIP(request)?.address))
	})
	// Liveness probe for the container healthcheck; answers while the DB is down.
	.get('/api/health', () => Response.json({ status: 'ok' }, { headers: { 'cache-control': 'no-store' } }))
	.get('/api/dashboard', ({ request }) => dashboard.GET(request))
	.post('/api/v1/usage', RAW, ({ request }) => usage.POST(request))
	.get('/api/v1/limits', ({ request }) => limits.GET(request))
	.post('/api/v1/limits', RAW, ({ request }) => limits.POST(request))
	.get('/api/v1/pool/v1/models', ({ request }) => poolModels.GET(request))
	// Model streams can go quiet longer than Bun's default ten seconds between chunks.
	.post('/api/v1/pool/v1/messages', RAW, ({ request, server }) => {
		server?.timeout(request, 120)
		return poolMessages.POST(request)
	})
	.post('/api/v1/pool/v1/responses', RAW, ({ request, server }) => {
		server?.timeout(request, 120)
		return poolResponses.POST(request)
	})
	.post('/api/v1/pool/v1/chat/completions', RAW, ({ request, server }) => {
		server?.timeout(request, 120)
		return poolChatCompletions.POST(request)
	})
	.use(publicWebRoutes)
	.use(userWebRoutes)
	.use(adminWebRoutes)
	.use(spaRoutes)

export type App = typeof app
export type {
	DashboardAnalysis,
	DashboardDTO,
	HistoryDTO,
	HistoryRow,
	LiveGroupUsage,
	PastWindow,
	WindowHistoryDTO,
} from './lib/data'

function statusOf(error: unknown) {
	if (typeof error !== 'object' || error === null) {
		return 500
	}
	if ('status' in error && typeof error.status === 'number') {
		return error.status
	}
	// better-auth's APIError carries its HTTP code here and a name in `status`.
	if ('statusCode' in error && typeof error.statusCode === 'number') {
		return error.statusCode
	}
	return 500
}

if (import.meta.main) {
	app.listen({
		hostname: process.env.HOST ?? '0.0.0.0',
		// Bun's own ceiling is 128 MB. Just above the largest capped reader (the pool's 32 MB), whose
		// 413 answers first; every other route is held to WEB_BODY_MAX by oversizedWebBody().
		maxRequestBodySize: 33 * 1024 * 1024,
		port: Number(process.env.PORT ?? 3000),
	})
	console.log(`UsageFleet listening on ${app.server?.url}`)
	// ADMIN_PASSWORD is how a fresh server gets its first account; runs after the entrypoint's migrations.
	seedAdmins().catch(error => console.error('admin seed failed', error))
	// One sweep a minute; in-process like the rate limits, so it assumes one instance.
	setInterval(() => {
		sendDueResetPushes(new Date()).catch(error => console.error('reset push sweep failed', error))
	}, 60_000)
	// Bun as the container's PID 1 has no default SIGTERM action: without this, `docker stop` waits 10 s and SIGKILLs.
	process.on('SIGTERM', async () => {
		await app.stop()
		process.exit(0)
	})
}
