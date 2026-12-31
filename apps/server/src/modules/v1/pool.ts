import { Elysia } from 'elysia'
import * as poolChatCompletions from './pool-chat-completions'
import * as poolMessages from './pool-messages'
import * as poolModels from './pool-models'
import * as poolResponses from './pool-responses'

/** The handlers read the raw request themselves (the capped bodies), so Elysia must not consume the body first. */
const RAW = { parse: 'none' } as const

/** What a client may send that older servers refuse, on every answer: a client that never saw a name sends plain, whole requests. */
const ACCEPTS = 'gzip, message-threads'

export const poolRoutes = new Elysia({ prefix: '/api/v1/pool/v1' })
	.onBeforeHandle(({ set }) => {
		set.headers['x-usagefleet-pool-accepts'] = ACCEPTS
	})
	.get('/models', ({ request }) => poolModels.GET(request))
	// Model streams can go quiet longer than Bun's default ten seconds between chunks.
	.post('/messages', RAW, ({ request, server }) => {
		server?.timeout(request, 120)
		return poolMessages.POST(request)
	})
	.post('/responses', RAW, ({ request, server }) => {
		server?.timeout(request, 120)
		return poolResponses.POST(request)
	})
	.post('/chat/completions', RAW, ({ request, server }) => {
		server?.timeout(request, 120)
		return poolChatCompletions.POST(request)
	})
