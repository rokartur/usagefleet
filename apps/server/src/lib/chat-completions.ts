import { createSseDataReader } from '@usagefleet/shared/usage/pool'
import { type } from 'arktype'

// OpenAI's Chat Completions, the one dialect every client speaks, translated to the Messages API
// (Claude) and the Responses API (Codex, Grok). Text, images, function tools and usage; nothing else.

const contentPart = type({ type: "'text'", text: 'string' }).or({ type: "'image_url'", image_url: { url: 'string' } })

const content = type('string').or(contentPart.array()).or('null')

const toolCall = type({
	id: '0 < string <= 200',
	type: "'function'",
	function: { name: '0 < string <= 200', arguments: 'string' },
})

const chatMessage = type({ role: "'system' | 'developer'", content })
	.or({ role: "'user'", content })
	.or({ role: "'assistant'", 'content?': content, 'tool_calls?': toolCall.array() })
	.or({ role: "'tool'", tool_call_id: '0 < string <= 200', content })

/** The part of a Chat Completions request the pool translates; any other field is dropped. */
export const ChatBody = type({
	model: '0 < string <= 200',
	messages: chatMessage.array().atLeastLength(1),
	'stream?': 'boolean',
	'tools?': type({
		type: "'function'",
		function: { name: '0 < string <= 200', 'description?': 'string', 'parameters?': 'object' },
	}).array(),
	'tool_choice?': type("'auto' | 'none' | 'required'").or({ type: "'function'", function: { name: 'string' } }),
	'max_tokens?': 'number.integer > 0',
	'max_completion_tokens?': 'number.integer > 0',
	'temperature?': 'number',
	'top_p?': 'number',
	'stop?': type('string').or('string[]'),
	'reasoning_effort?': '0 < string <= 20',
})

type Chat = typeof ChatBody.infer
type Content = typeof content.infer

// Anthropic requires max_tokens; OpenAI clients usually leave it out.
const DEFAULT_MAX_TOKENS = 8192
const EMPTY_SCHEMA = { properties: {}, type: 'object' }

const textOf = (value: Content | undefined) =>
	typeof value === 'string' ? value : (value ?? []).flatMap(p => (p.type === 'text' ? [p.text] : [])).join('')

const parts = (value: Content | undefined) =>
	typeof value === 'string' ? [{ text: value, type: 'text' as const }] : (value ?? [])

const systemText = (body: Chat) =>
	body.messages.flatMap(m => (m.role === 'system' || m.role === 'developer' ? [textOf(m.content)] : [])).join('\n\n')

function toolArguments(raw: string): unknown {
	try {
		return JSON.parse(raw || '{}')
	} catch {
		throw new TypeError('tool_calls[].function.arguments must be a JSON object')
	}
}

function claudeImage(url: string) {
	if (!url.startsWith('data:')) {
		return { source: { type: 'url', url }, type: 'image' }
	}
	const [meta = '', data = ''] = url.slice('data:'.length).split(',')
	return { source: { data, media_type: meta.split(';')[0], type: 'base64' }, type: 'image' }
}

/** A Chat Completions request as Anthropic's Messages request. Throws a TypeError on malformed tool arguments. */
export function toMessagesRequest(body: Chat) {
	const messages: { role: 'user' | 'assistant'; content: object[] }[] = []
	// Anthropic wants turns to alternate, and tool results arrive as their own chat messages.
	const add = (role: 'user' | 'assistant', blocks: object[]) => {
		const last = messages.at(-1)
		if (blocks.length === 0) {
			return
		}
		if (last?.role === role) {
			last.content.push(...blocks)
		} else {
			messages.push({ content: blocks, role })
		}
	}
	for (const m of body.messages) {
		if (m.role === 'user') {
			add(
				'user',
				parts(m.content).flatMap((p): object[] =>
					p.type === 'text'
						? p.text
							? [{ text: p.text, type: 'text' }]
							: []
						: [claudeImage(p.image_url.url)],
				),
			)
		} else if (m.role === 'assistant') {
			const text = textOf(m.content)
			add('assistant', [
				...(text ? [{ text, type: 'text' }] : []),
				...(m.tool_calls ?? []).map(c => ({
					id: c.id,
					input: toolArguments(c.function.arguments),
					name: c.function.name,
					type: 'tool_use',
				})),
			])
		} else if (m.role === 'tool') {
			add('user', [{ content: textOf(m.content), tool_use_id: m.tool_call_id, type: 'tool_result' }])
		}
	}
	const system = systemText(body)
	const choice = body.tool_choice
	return {
		max_tokens: body.max_tokens ?? body.max_completion_tokens ?? DEFAULT_MAX_TOKENS,
		messages,
		model: body.model,
		stream: body.stream ?? false,
		...(system && { system }),
		...(body.temperature !== undefined && { temperature: body.temperature }),
		...(body.top_p !== undefined && { top_p: body.top_p }),
		...(body.stop !== undefined && { stop_sequences: [body.stop].flat() }),
		...(body.tools && {
			tools: body.tools.map(t => ({
				description: t.function.description,
				input_schema: t.function.parameters ?? EMPTY_SCHEMA,
				name: t.function.name,
			})),
		}),
		...(choice && {
			tool_choice:
				typeof choice === 'object'
					? { name: choice.function.name, type: 'tool' }
					: { type: choice === 'required' ? 'any' : choice },
		}),
	}
}

/**
 * A Chat Completions request as a Responses request. Always streamed and never stored: the
 * Codex backend refuses anything else. Sampling and token caps are dropped for the same reason.
 */
export function toResponsesRequest(body: Chat) {
	const input: object[] = []
	for (const m of body.messages) {
		if (m.role === 'user') {
			input.push({
				content: parts(m.content).map(p =>
					p.type === 'text'
						? { text: p.text, type: 'input_text' }
						: { image_url: p.image_url.url, type: 'input_image' },
				),
				role: 'user',
			})
		} else if (m.role === 'assistant') {
			const text = textOf(m.content)
			if (text) {
				input.push({ content: [{ text, type: 'output_text' }], role: 'assistant' })
			}
			for (const c of m.tool_calls ?? []) {
				input.push({
					arguments: c.function.arguments,
					call_id: c.id,
					name: c.function.name,
					type: 'function_call',
				})
			}
		} else if (m.role === 'tool') {
			input.push({ call_id: m.tool_call_id, output: textOf(m.content), type: 'function_call_output' })
		}
	}
	const choice = body.tool_choice
	return {
		input,
		instructions: systemText(body),
		model: body.model,
		store: false,
		stream: true,
		...(body.reasoning_effort && { reasoning: { effort: body.reasoning_effort } }),
		...(body.tools && {
			tools: body.tools.map(t => ({
				description: t.function.description,
				name: t.function.name,
				parameters: t.function.parameters ?? EMPTY_SCHEMA,
				type: 'function',
			})),
		}),
		...(choice && {
			tool_choice: typeof choice === 'object' ? { name: choice.function.name, type: 'function' } : choice,
		}),
	}
}

const TOKENS = 'number.integer >= 0'

const claudeUsage = type({
	'input_tokens?': TOKENS,
	'output_tokens?': TOKENS,
	'cache_creation_input_tokens?': TOKENS,
	'cache_read_input_tokens?': TOKENS,
})

const responsesUsage = type({ 'input_tokens?': TOKENS, 'output_tokens?': TOKENS })

const claudeReply = type({
	id: 'string',
	model: 'string',
	content: type({
		type: 'string',
		'text?': 'string',
		'id?': 'string',
		'name?': 'string',
		'input?': 'unknown',
	}).array(),
	'stop_reason?': 'string | null',
	usage: claudeUsage,
})

const responsesReply = type({
	id: 'string',
	model: 'string',
	'incomplete_details?': type({ 'reason?': 'string' }).or('null'),
	output: type({
		type: 'string',
		'content?': type({ type: 'string', 'text?': 'string' }).array(),
		'call_id?': 'string',
		'name?': 'string',
		'arguments?': 'string',
	}).array(),
	'usage?': responsesUsage.or('null'),
})

const claudeFinish = (reason: string | null | undefined) =>
	reason === 'tool_use' ? 'tool_calls' : reason === 'max_tokens' ? 'length' : 'stop'

const claudePromptTokens = (u: typeof claudeUsage.infer) =>
	(u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)

const chatUsage = (prompt: number, completion: number) => ({
	completion_tokens: completion,
	prompt_tokens: prompt,
	total_tokens: prompt + completion,
})

const nowSec = () => Math.floor(Date.now() / 1000)

function completion(
	reply: { id: string; model: string },
	text: string,
	toolCalls: object[],
	finish: string,
	usage: object,
) {
	return {
		choices: [
			{
				finish_reason: finish,
				index: 0,
				message: {
					content: text || null,
					role: 'assistant',
					...(toolCalls.length > 0 && { tool_calls: toolCalls }),
				},
			},
		],
		created: nowSec(),
		id: reply.id,
		model: reply.model,
		object: 'chat.completion',
		usage,
	}
}

/** A finished Messages reply as a chat completion; throws on a body that is no message. */
export function chatFromMessage(body: unknown) {
	const reply = claudeReply.assert(body)
	const text = reply.content.flatMap(b => (b.type === 'text' && b.text ? [b.text] : [])).join('')
	const toolCalls = reply.content.flatMap(b =>
		b.type === 'tool_use'
			? [{ function: { arguments: JSON.stringify(b.input ?? {}), name: b.name }, id: b.id, type: 'function' }]
			: [],
	)
	const usage = chatUsage(claudePromptTokens(reply.usage), reply.usage.output_tokens ?? 0)
	return completion(reply, text, toolCalls, claudeFinish(reply.stop_reason), usage)
}

/** A finished Responses reply as a chat completion; throws on a body that is no response. */
export function chatFromResponse(body: unknown) {
	const reply = responsesReply.assert(body)
	let text = ''
	const toolCalls: object[] = []
	for (const item of reply.output) {
		if (item.type === 'message') {
			text += (item.content ?? []).flatMap(c => (c.type === 'output_text' && c.text ? [c.text] : [])).join('')
		} else if (item.type === 'function_call') {
			toolCalls.push({
				function: { arguments: item.arguments, name: item.name },
				id: item.call_id,
				type: 'function',
			})
		}
	}
	const finish =
		toolCalls.length > 0
			? 'tool_calls'
			: reply.incomplete_details?.reason === 'max_output_tokens'
				? 'length'
				: 'stop'
	const usage = chatUsage(reply.usage?.input_tokens ?? 0, reply.usage?.output_tokens ?? 0)
	return completion(reply, text, toolCalls, finish, usage)
}

const messagesEvent = type({ type: "'message_start'", message: { id: 'string', model: 'string', usage: claudeUsage } })
	.or({
		type: "'content_block_start'",
		index: 'number',
		content_block: { type: 'string', 'id?': 'string', 'name?': 'string' },
	})
	.or({
		type: "'content_block_delta'",
		index: 'number',
		delta: { type: 'string', 'text?': 'string', 'partial_json?': 'string' },
	})
	.or({ type: "'message_delta'", delta: { 'stop_reason?': 'string | null' }, 'usage?': claudeUsage })
	.or({ type: "'error'", error: 'object' })

const responsesEvent = type({ type: "'response.created'", response: { id: 'string', model: 'string' } })
	.or({ type: "'response.output_text.delta'", delta: 'string' })
	.or({
		type: "'response.output_item.added'",
		item: { type: 'string', 'id?': 'string', 'call_id?': 'string', 'name?': 'string' },
	})
	.or({ type: "'response.function_call_arguments.delta'", item_id: 'string', delta: 'string' })
	.or({
		type: "'response.completed' | 'response.incomplete' | 'response.failed'",
		response: {
			'incomplete_details?': type({ 'reason?': 'string' }).or('null'),
			'error?': 'object | null',
			'usage?': responsesUsage.or('null'),
		},
	})
	.or({ type: "'error'" })

/**
 * Turns a streamed Messages or Responses reply into Chat Completions chunks as its bytes pass.
 * `push` returns the SSE text to send for each upstream chunk, `end` what closes the stream.
 */
export function createChatStream(format: 'messages' | 'responses') {
	let id = ''
	let model = ''
	const created = nowSec()
	let out = ''
	let finished = false
	let promptTokens = 0
	// Anthropic's block index, or the Responses item id, to the chat tool call index.
	const tools = new Map<number | string, number>()

	const send = (payload: object) => {
		out += `data: ${JSON.stringify(payload)}\n\n`
	}
	const chunk = (delta: object, finish: string | null = null, extra: object = {}) =>
		send({
			choices: [{ delta, finish_reason: finish, index: 0 }],
			created,
			id,
			model,
			object: 'chat.completion.chunk',
			...extra,
		})
	const finish = (reason: string, completionTokens: number) => {
		finished = true
		chunk({}, reason, { usage: chatUsage(promptTokens, completionTokens) })
	}
	const toolDelta = (index: number, call: object) => chunk({ tool_calls: [{ index, ...call }] })
	let stopReason: string | null | undefined = null
	let outputTokens = 0

	const onMessages = (json: unknown) => {
		const e = messagesEvent(json)
		if (e instanceof type.errors) {
			return
		}
		if (e.type === 'message_start') {
			;({ id, model } = e.message)
			promptTokens = claudePromptTokens(e.message.usage)
			chunk({ content: '', role: 'assistant' })
		} else if (e.type === 'content_block_start' && e.content_block.type === 'tool_use') {
			tools.set(e.index, tools.size)
			toolDelta(tools.size - 1, {
				function: { arguments: '', name: e.content_block.name },
				id: e.content_block.id,
				type: 'function',
			})
		} else if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') {
			chunk({ content: e.delta.text })
		} else if (e.type === 'content_block_delta' && e.delta.type === 'input_json_delta') {
			toolDelta(tools.get(e.index) ?? 0, { function: { arguments: e.delta.partial_json } })
		} else if (e.type === 'message_delta') {
			stopReason = e.delta.stop_reason ?? stopReason
			outputTokens = e.usage?.output_tokens ?? outputTokens
			finish(claudeFinish(stopReason), outputTokens)
		} else if (e.type === 'error') {
			finished = true
			send({ error: e.error })
		}
	}

	const onResponses = (json: unknown) => {
		const e = responsesEvent(json)
		if (e instanceof type.errors) {
			return
		}
		if (e.type === 'response.created') {
			;({ id, model } = e.response)
			chunk({ content: '', role: 'assistant' })
		} else if (e.type === 'response.output_text.delta') {
			chunk({ content: e.delta })
		} else if (e.type === 'response.output_item.added' && e.item.type === 'function_call' && e.item.id) {
			tools.set(e.item.id, tools.size)
			toolDelta(tools.size - 1, {
				function: { arguments: '', name: e.item.name },
				id: e.item.call_id,
				type: 'function',
			})
		} else if (e.type === 'response.function_call_arguments.delta') {
			toolDelta(tools.get(e.item_id) ?? 0, { function: { arguments: e.delta } })
		} else if (e.type === 'error' || e.type === 'response.failed') {
			finished = true
			send({ error: 'response' in e ? (e.response.error ?? { message: 'response failed' }) : json })
		} else if (e.type === 'response.completed' || e.type === 'response.incomplete') {
			promptTokens = e.response.usage?.input_tokens ?? 0
			const reason =
				tools.size > 0
					? 'tool_calls'
					: e.response.incomplete_details?.reason === 'max_output_tokens'
						? 'length'
						: 'stop'
			finish(reason, e.response.usage?.output_tokens ?? 0)
		}
	}

	const read = createSseDataReader('', format === 'messages' ? onMessages : onResponses)
	return {
		push(bytes: Uint8Array) {
			read(bytes)
			const text = out
			out = ''
			return text
		},
		end() {
			if (!finished) {
				finish(claudeFinish(stopReason), outputTokens)
			}
			const text = `${out}data: [DONE]\n\n`
			out = ''
			return text
		},
	}
}
