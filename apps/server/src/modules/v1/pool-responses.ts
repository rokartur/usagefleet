import { providerFor } from '@usagefleet/shared/usage/pool'
import { apiError, authenticatePool, ResponsesBody, sendPool } from '../../lib/pool'
import { readJsonCapped } from '../../lib/rate-limit'

// Same ceiling as the Messages route: a long agent session with images.
const MAX_BODY = 32 * 1024 * 1024

/** OpenAI's Responses API over the caller's ChatGPT (Codex) or Grok accounts, picked by the model. */
export async function POST(req: Request) {
	const auth = await authenticatePool(req, 'pool')
	if ('response' in auth) {
		return auth.response
	}
	const body = await readJsonCapped(req, MAX_BODY, ResponsesBody, auth.device.id)
	if (!body.ok) {
		return body.response
	}
	const provider = providerFor(body.value.model)
	if (provider !== 'codex' && provider !== 'grok') {
		return apiError(400, 'invalid_request_error', 'The Responses API serves gpt-* and grok-* models.')
	}
	return sendPool(auth.device, req, {
		clientStreams: body.value.stream ?? false,
		path: '/responses',
		// The Codex backend refuses a request that is not streamed, is stored, or lacks instructions.
		payload: { instructions: '', ...body.value, store: false, stream: true },
		provider,
		reply: 'native',
	})
}
