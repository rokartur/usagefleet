import { withIdentity } from '@usagefleet/shared/usage/pool'
import { authenticatePool, MessagesBody, sendPool } from '../../lib/pool'
import { readJsonCapped } from '../../lib/rate-limit'

// Anthropic's own ceiling for a Messages request.
const MAX_BODY = 32 * 1024 * 1024

/** Anthropic's Messages API over the caller's pool of Claude accounts: the same body, a device token as the key. */
export async function POST(req: Request) {
	const auth = await authenticatePool(req, 'pool')
	if ('response' in auth) {
		return auth.response
	}
	const body = await readJsonCapped(req, MAX_BODY, MessagesBody, auth.device.id)
	if (!body.ok) {
		return body.response
	}
	return sendPool(auth.device, req, {
		clientStreams: body.value.stream ?? false,
		path: '/messages',
		// Anthropic refuses a continue with a system prompt: the thread kept the create's, identity block included.
		payload: body.value.thread?.type === 'continue' ? body.value : withIdentity(body.value),
		provider: 'claude',
		reply: 'native',
		thread: body.value.thread,
	})
}
