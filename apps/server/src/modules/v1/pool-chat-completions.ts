import { providerFor, withIdentity } from '@usagefleet/shared/usage/pool'
import { ChatBody, toMessagesRequest, toResponsesRequest } from '../../lib/chat-completions'
import { apiError, authenticatePool, sendPool } from '../../lib/pool'
import { readJsonCapped } from '../../lib/rate-limit'

const MAX_BODY = 32 * 1024 * 1024

/** OpenAI's Chat Completions over every pooled provider, translated to the one the model belongs to. */
export async function POST(req: Request) {
	const auth = await authenticatePool(req, 'pool')
	if ('response' in auth) {
		return auth.response
	}
	const body = await readJsonCapped(req, MAX_BODY, ChatBody, auth.device.id)
	if (!body.ok) {
		return body.response
	}
	const provider = providerFor(body.value.model)
	if (!provider) {
		return apiError(400, 'invalid_request_error', 'The pool serves claude-*, gpt-* and grok-* models.')
	}
	let payload: { model: string }
	try {
		payload = provider === 'claude' ? withIdentity(toMessagesRequest(body.value)) : toResponsesRequest(body.value)
	} catch (error) {
		// Malformed tool call arguments are the client's mistake, not ours.
		if (error instanceof TypeError) {
			return apiError(400, 'invalid_request_error', error.message)
		}
		throw error
	}
	return sendPool(auth.device, req, {
		clientStreams: body.value.stream ?? false,
		path: provider === 'claude' ? '/messages' : '/responses',
		payload,
		provider,
		reply: 'chat',
	})
}
