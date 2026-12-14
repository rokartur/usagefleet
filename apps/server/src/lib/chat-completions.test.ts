import { describe, expect, it } from 'vitest'
import {
	chatFromMessage,
	chatFromResponse,
	ChatBody,
	createChatStream,
	toMessagesRequest,
	toResponsesRequest,
} from './chat-completions'

const chat = (body: unknown) => ChatBody.assert(body)

const conversation = chat({
	messages: [
		{ content: 'Be brief.', role: 'system' },
		{
			content: [
				{ text: 'Weather here?', type: 'text' },
				{ image_url: { url: 'data:image/png;base64,AAAA' }, type: 'image_url' },
			],
			role: 'user',
		},
		{
			content: null,
			role: 'assistant',
			tool_calls: [
				{ function: { arguments: '{"city":"Oslo"}', name: 'weather' }, id: 'call_1', type: 'function' },
			],
		},
		{ content: 'rain', role: 'tool', tool_call_id: 'call_1' },
		{ content: 'And tomorrow?', role: 'user' },
	],
	model: 'm',
	tool_choice: 'required',
	tools: [{ function: { name: 'weather', parameters: { type: 'object' } }, type: 'function' }],
})

const sse = (events: object[]) => new TextEncoder().encode(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''))

/** The chat chunks of a translated stream, without the closing [DONE]. */
const chunks = (text: string) =>
	text
		.split('\n\n')
		.filter(line => line.startsWith('data: {'))
		.map(line => JSON.parse(line.slice(6)))

describe(toMessagesRequest, () => {
	it('moves the system prompt out, merges a tool result into the next user turn, and maps tools', () => {
		const request = toMessagesRequest(conversation)
		expect(request.system).toBe('Be brief.')
		expect(request.max_tokens).toBe(8192)
		expect(request.tool_choice).toStrictEqual({ type: 'any' })
		expect(request.tools).toStrictEqual([
			{ description: undefined, input_schema: { type: 'object' }, name: 'weather' },
		])
		expect(request.messages).toStrictEqual([
			{
				content: [
					{ text: 'Weather here?', type: 'text' },
					{ source: { data: 'AAAA', media_type: 'image/png', type: 'base64' }, type: 'image' },
				],
				role: 'user',
			},
			{
				content: [{ id: 'call_1', input: { city: 'Oslo' }, name: 'weather', type: 'tool_use' }],
				role: 'assistant',
			},
			{
				content: [
					{ content: 'rain', tool_use_id: 'call_1', type: 'tool_result' },
					{ text: 'And tomorrow?', type: 'text' },
				],
				role: 'user',
			},
		])
	})

	it('refuses tool arguments that are not JSON', () => {
		const broken = chat({
			messages: [
				{
					role: 'assistant',
					tool_calls: [{ function: { arguments: '{oops', name: 'f' }, id: 'c', type: 'function' }],
				},
			],
			model: 'm',
		})
		expect(() => toMessagesRequest(broken)).toThrow(TypeError)
	})
})

describe(toResponsesRequest, () => {
	it('streams, stores nothing and turns tool turns into function items', () => {
		const request = toResponsesRequest(conversation)
		expect(request).toMatchObject({
			instructions: 'Be brief.',
			store: false,
			stream: true,
			tool_choice: 'required',
		})
		expect(request.input).toStrictEqual([
			{
				content: [
					{ text: 'Weather here?', type: 'input_text' },
					{ image_url: 'data:image/png;base64,AAAA', type: 'input_image' },
				],
				role: 'user',
			},
			{ arguments: '{"city":"Oslo"}', call_id: 'call_1', name: 'weather', type: 'function_call' },
			{ call_id: 'call_1', output: 'rain', type: 'function_call_output' },
			{ content: [{ text: 'And tomorrow?', type: 'input_text' }], role: 'user' },
		])
	})
})

describe(chatFromMessage, () => {
	it('counts cached input as prompt tokens and reports a tool call', () => {
		const completion = chatFromMessage({
			content: [
				{ text: 'Checking.', type: 'text' },
				{ id: 'toolu_1', input: { city: 'Oslo' }, name: 'weather', type: 'tool_use' },
			],
			id: 'msg_1',
			model: 'claude-x',
			stop_reason: 'tool_use',
			usage: { cache_read_input_tokens: 90, input_tokens: 10, output_tokens: 5 },
		})
		expect(completion.choices[0]).toStrictEqual({
			finish_reason: 'tool_calls',
			index: 0,
			message: {
				content: 'Checking.',
				role: 'assistant',
				tool_calls: [
					{ function: { arguments: '{"city":"Oslo"}', name: 'weather' }, id: 'toolu_1', type: 'function' },
				],
			},
		})
		expect(completion.usage).toStrictEqual({ completion_tokens: 5, prompt_tokens: 100, total_tokens: 105 })
	})
})

describe(chatFromResponse, () => {
	it('joins the message text and stops at the token cap as length', () => {
		const completion = chatFromResponse({
			id: 'resp_1',
			incomplete_details: { reason: 'max_output_tokens' },
			model: 'gpt-x',
			output: [
				{ content: [], type: 'reasoning' },
				{
					content: [
						{ text: 'Hel', type: 'output_text' },
						{ text: 'lo', type: 'output_text' },
					],
					type: 'message',
				},
			],
			usage: { input_tokens: 7, output_tokens: 2 },
		})
		expect(completion.choices[0]?.message.content).toBe('Hello')
		expect(completion.choices[0]?.finish_reason).toBe('length')
	})
})

describe(createChatStream, () => {
	it('turns a streamed Messages reply with a tool call into chat chunks', () => {
		const stream = createChatStream('messages')
		const text =
			stream.push(
				sse([
					{ message: { id: 'msg_1', model: 'claude-x', usage: { input_tokens: 3 } }, type: 'message_start' },
					{ content_block: { text: '', type: 'text' }, index: 0, type: 'content_block_start' },
					{ delta: { text: 'Hi', type: 'text_delta' }, index: 0, type: 'content_block_delta' },
					{
						content_block: { id: 'toolu_1', name: 'f', type: 'tool_use' },
						index: 1,
						type: 'content_block_start',
					},
					{
						delta: { partial_json: '{"a":', type: 'input_json_delta' },
						index: 1,
						type: 'content_block_delta',
					},
					{ delta: { stop_reason: 'tool_use' }, type: 'message_delta', usage: { output_tokens: 9 } },
				]),
			) + stream.end()
		const deltas = chunks(text).map(c => c.choices[0])
		expect(deltas.map(d => d.delta)).toStrictEqual([
			{ content: '', role: 'assistant' },
			{ content: 'Hi' },
			{ tool_calls: [{ function: { arguments: '', name: 'f' }, id: 'toolu_1', index: 0, type: 'function' }] },
			{ tool_calls: [{ function: { arguments: '{"a":' }, index: 0 }] },
			{},
		])
		expect(deltas.at(-1).finish_reason).toBe('tool_calls')
		expect(chunks(text).at(-1).usage).toStrictEqual({ completion_tokens: 9, prompt_tokens: 3, total_tokens: 12 })
		expect(text).toMatch(/data: \[DONE\]\n\n$/)
	})

	it('turns a streamed Responses reply into chat chunks', () => {
		const stream = createChatStream('responses')
		const text =
			stream.push(
				sse([
					{ response: { id: 'resp_1', model: 'gpt-x' }, type: 'response.created' },
					{ delta: 'Yo', type: 'response.output_text.delta' },
					{ response: { usage: { input_tokens: 4, output_tokens: 1 } }, type: 'response.completed' },
				]),
			) + stream.end()
		const parsed = chunks(text)
		expect(parsed.map(c => c.choices[0].delta)).toStrictEqual([
			{ content: '', role: 'assistant' },
			{ content: 'Yo' },
			{},
		])
		expect(parsed.at(-1)).toMatchObject({ choices: [{ finish_reason: 'stop' }], id: 'resp_1', model: 'gpt-x' })
	})
})
