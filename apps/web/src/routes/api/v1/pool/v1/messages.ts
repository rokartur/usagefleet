import { createFileRoute } from '@tanstack/react-router'
import { authenticatePool, MessagesBody, sendPoolMessages } from '@/lib/pool'
import { readJsonCapped } from '@/lib/rate-limit'

// Anthropic's own ceiling for a Messages request.
const MAX_BODY = 32 * 1024 * 1024

/** Anthropic's Messages API over the caller's pool of Claude accounts: the same body, a device token as the key. */
async function POST(req: Request) {
	const auth = await authenticatePool(req, 'pool')
	if ('response' in auth) {
		return auth.response
	}
	const body = await readJsonCapped(req, MAX_BODY, MessagesBody)
	if (!body.ok) {
		return body.response
	}
	return sendPoolMessages(auth.device, req, body.value)
}

export const Route = createFileRoute('/api/v1/pool/v1/messages')({
	server: {
		handlers: {
			POST: ({ request }) => POST(request),
		},
	},
})
