import { describe, expect, it } from 'vitest'
import {
	accountLabel,
	codexLimitedUntil,
	codexReading,
	createResponsesReader,
	createUsageReader,
	groupHeaders,
	headerReading,
	limitedUntil,
	messageUsage,
	oauthUsageReading,
	poolBudgetPct,
	poolHeaders,
	poolLoad,
	poolOrder,
	poolUsed,
	providerFor,
	responseUsage,
	withIdentity,
} from './pool'

const now = new Date('2026-03-10T12:00:00Z')
const later = new Date('2026-03-10T15:00:00Z')
const earlier = new Date('2026-03-10T11:00:00Z')

const account = (id: string, fiveHourPct: number | null, sevenDayPct: number | null, fiveHourResetsAt = later) => ({
	fiveHourPct,
	fiveHourResetsAt,
	id,
	sevenDayPct,
	sevenDayResetsAt: later,
})

describe(poolLoad, () => {
	it('is the fuller window', () => {
		expect(poolLoad(account('a', 20, 70), now)).toBe(70)
	})

	it('reads a window past its reset as empty', () => {
		expect(poolLoad(account('a', 100, 30, earlier), now)).toBe(30)
	})
})

describe(poolOrder, () => {
	const accounts = [account('a', 60, 60), account('b', 10, 20), account('full', 100, 40)]

	it('puts the emptiest account first and leaves a full one out', () => {
		expect(poolOrder(accounts, undefined, now).map(a => a.id)).toStrictEqual(['b', 'a'])
	})

	it('keeps a session on its account while that has room', () => {
		expect(poolOrder(accounts, 'a', now).map(a => a.id)).toStrictEqual(['a', 'b'])
	})

	it('moves a session off an account that filled up', () => {
		expect(poolOrder(accounts, 'full', now).map(a => a.id)).toStrictEqual(['b', 'a'])
	})

	it('uses manual order even for a pinned session and returns to the first account after reset', () => {
		const ordered = [account('first', 100, 80), account('second', 85, 10), account('pinned', 0, 0)]
		expect(poolOrder(ordered, 'pinned', now, true).map(a => a.id)).toStrictEqual(['second', 'pinned'])
		expect(poolOrder(ordered, 'second', later, true)).toStrictEqual(ordered)
	})

	it('skips a full week and defers a full window without a reset even when pinned', () => {
		const unknown = { ...account('unknown', 100, 40), fiveHourResetsAt: null }
		const ordered = [unknown, account('weekly', 0, 100), account('open', 90, 30)]
		expect(poolOrder(ordered, 'unknown', now, true).map(a => a.id)).toStrictEqual(['open', 'unknown'])
	})

	// Nothing would ever clear the reading: no request reaches an account that is left out.
	it('tries a full account last when its reading names no reset', () => {
		const unknown = { ...account('unknown', 100, 40), fiveHourResetsAt: null }
		expect(poolOrder([unknown, ...accounts], undefined, now).map(a => a.id)).toStrictEqual(['b', 'a', 'unknown'])
	})
})

describe(poolBudgetPct, () => {
	it('reads points against the slice of the whole pool: 10% of two accounts is 20 points', () => {
		expect(poolBudgetPct(20, 0.1, 0, 2)).toBe(100)
		expect(poolBudgetPct(30, 0.1, 0, 2)).toBe(150)
	})

	it('takes watch-only points off the top, and without a slice reads the plain share', () => {
		expect(poolBudgetPct(10, 0.1, 100, 2)).toBe(100)
		expect(poolBudgetPct(50, undefined, 0, 2)).toBe(25)
	})
})

describe(poolUsed, () => {
	it('sums each window over the accounts', () => {
		expect(poolUsed([account('a', 50, 30), account('b', 30, 10)], now)).toStrictEqual({
			fiveHourPct: 80,
			sevenDayPct: 40,
		})
	})

	it('skips a window that already reset', () => {
		expect(poolUsed([account('a', 50, 30, earlier), account('b', 30, 10)], now).fiveHourPct).toBe(30)
	})
})

describe(poolHeaders, () => {
	it('reports the share of the whole pool and the first reset', () => {
		expect(
			poolHeaders([account('a', 50, 30), account('b', 30, 10, new Date('2026-03-10T13:00:00Z'))], now),
		).toStrictEqual({
			'anthropic-ratelimit-unified-5h-reset': '1773147600',
			'anthropic-ratelimit-unified-5h-utilization': '0.4',
			'anthropic-ratelimit-unified-7d-reset': '1773154800',
			'anthropic-ratelimit-unified-7d-utilization': '0.2',
			'x-usagefleet-pool-accounts': '2',
		})
	})

	it('leaves out a window no account has open', () => {
		expect(poolHeaders([account('a', null, 30)], now)).toStrictEqual({
			'anthropic-ratelimit-unified-7d-reset': '1773154800',
			'anthropic-ratelimit-unified-7d-utilization': '0.3',
			'x-usagefleet-pool-accounts': '1',
		})
	})
})

describe(groupHeaders, () => {
	const group = { sessionBudgetPct: 11.3, weeklyBudgetPct: 8.2 }

	it("reports the group's budget for each window the pool reports", () => {
		const windows = poolHeaders([account('a', 50, 30)], now)
		expect(groupHeaders(windows, group)).toStrictEqual({
			'x-usagefleet-group-5h-pct': '11.3',
			'x-usagefleet-group-7d-pct': '8.2',
		})
		expect(groupHeaders(poolHeaders([account('a', null, 30)], now), group)).toStrictEqual({
			'x-usagefleet-group-7d-pct': '8.2',
		})
	})

	it('sends nothing for a device in no group', () => {
		expect(groupHeaders(poolHeaders([account('a', 50, 30)], now), undefined)).toStrictEqual({})
	})
})

describe(headerReading, () => {
	it('turns the utilization fraction and unix reset into a limits report', () => {
		const headers = new Headers({
			'anthropic-ratelimit-unified-5h-reset': '1773154800',
			'anthropic-ratelimit-unified-5h-utilization': '0.1234',
			'anthropic-ratelimit-unified-7d-reset': '1773500400',
			'anthropic-ratelimit-unified-7d-utilization': '1.02',
		})
		expect(headerReading(headers)).toStrictEqual({
			fiveHourPct: 12.3,
			fiveHourResetsAt: '2026-03-10T15:00:00.000Z',
			sevenDayPct: 100,
			sevenDayResetsAt: '2026-03-14T15:00:00.000Z',
		})
	})

	it('reports a window the reply did not carry as null', () => {
		expect(headerReading(new Headers()).fiveHourPct).toBeNull()
	})
})

describe(oauthUsageReading, () => {
	it('reads percent utilization and ISO resets', () => {
		expect(
			oauthUsageReading({
				five_hour: { resets_at: '2026-03-10T15:00:00+00:00', utilization: 12.34 },
				seven_day: { resets_at: '2026-03-14T15:00:00Z', utilization: 43 },
			}),
		).toStrictEqual({
			fiveHourPct: 12.3,
			fiveHourResetsAt: '2026-03-10T15:00:00.000Z',
			modelLimits: [],
			noFiveHourWindow: false,
			sevenDayPct: 43,
			sevenDayResetsAt: '2026-03-14T15:00:00.000Z',
		})
	})

	it('reports a missing or junk window as null', () => {
		expect(oauthUsageReading({ five_hour: null, seven_day: { utilization: 'x' } })).toStrictEqual({
			fiveHourPct: null,
			fiveHourResetsAt: null,
			modelLimits: [],
			noFiveHourWindow: false,
			sevenDayPct: null,
			sevenDayResetsAt: null,
		})
	})

	it('tells an account that lost its 5h window from a payload that dropped it', () => {
		const seven_day = { resets_at: '2026-03-14T15:00:00Z', utilization: 3 }
		const weekly = { group: 'weekly', kind: 'weekly_all', percent: 3, scope: null }
		const session = { group: 'session', kind: 'session', percent: 0, scope: null }
		const lost = (body: object) => oauthUsageReading({ five_hour: null, seven_day, ...body }).noFiveHourWindow

		expect(lost({ limits: [weekly] })).toBeTruthy()
		expect(lost({ limits: [session, weekly] })).toBeFalsy()
		expect(lost({ limits: [] })).toBeFalsy()
		expect(lost({})).toBeFalsy()
		expect(lost({ five_hour: { utilization: 0 }, limits: [weekly] })).toBeFalsy()
	})

	it('reads model-scoped caps from limits[] and skips account-wide ones', () => {
		const { modelLimits } = oauthUsageReading({
			limits: [
				{ group: 'weekly', percent: 44, resets_at: '2026-03-14T15:00:00Z', scope: null },
				{
					group: 'weekly',
					kind: 'weekly_scoped',
					percent: 24.56,
					resets_at: '2026-03-14T15:00:00Z',
					scope: { model: { display_name: 'Fable' } },
				},
				{ group: 'session', percent: 'x', scope: { model: { id: 'opus' } } },
			],
		})
		expect(modelLimits).toStrictEqual([
			{ model: 'fable', pct: 24.6, resetsAt: '2026-03-14T15:00:00.000Z', window: '7d' },
		])
	})
})

describe(limitedUntil, () => {
	it('waits for the reset when the subscription is out', () => {
		const headers = new Headers({
			'anthropic-ratelimit-unified-reset': '1773154800',
			'anthropic-ratelimit-unified-status': 'rejected',
			'retry-after': '5',
		})
		expect(limitedUntil(headers, 0)).toBe(1_773_154_800_000)
	})

	it('waits retry-after on a burst limit, a minute without one', () => {
		expect(limitedUntil(new Headers({ 'retry-after': '5' }), 1000)).toBe(6000)
		expect(limitedUntil(new Headers(), 1000)).toBe(61_000)
	})
})

describe(withIdentity, () => {
	it('opens the system prompt with the Claude Code block', () => {
		const { system } = withIdentity({ model: 'm', system: 'Be brief.' })
		expect(system.map(block => 'text' in block && block.text)).toStrictEqual([
			"You are Claude Code, Anthropic's official CLI for Claude.",
			'Be brief.',
		])
		expect(withIdentity({}).system).toHaveLength(1)
	})
})

const sse = (events: object[]) => events.map(e => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join('')

describe(createUsageReader, () => {
	it('recognizes message_stop split across chunks', () => {
		const reader = createUsageReader()
		const encoder = new TextEncoder()
		reader.push(encoder.encode('data: {"type":"message_'))
		expect(reader.terminalEvent()).toBeFalsy()
		reader.push(encoder.encode('stop"}\r\n\r\n'))
		expect(reader.terminalEvent()).toBeTruthy()
	})

	const stream = sse([
		{
			message: {
				id: 'msg_1',
				model: 'claude-opus-4-7',
				usage: {
					cache_creation: { ephemeral_1h_input_tokens: 40, ephemeral_5m_input_tokens: 10 },
					cache_creation_input_tokens: 50,
					cache_read_input_tokens: 900,
					input_tokens: 7,
					output_tokens: 1,
					service_tier: 'standard',
				},
			},
			type: 'message_start',
		},
		{ delta: { text: 'the "usage" word in a text delta', type: 'text_delta' }, type: 'content_block_delta' },
		{ delta: { stop_reason: 'end_turn' }, type: 'message_delta', usage: { output_tokens: 321 } },
	])

	it('reads the input side from message_start and the last output total, across any chunking', () => {
		const bytes = new TextEncoder().encode(stream)
		for (const size of [bytes.length, 7]) {
			const reader = createUsageReader()
			for (let at = 0; at < bytes.length; at += size) {
				reader.push(bytes.slice(at, at + size))
			}
			expect(reader.result()).toStrictEqual({
				cacheCreation1hTokens: 40,
				cacheCreation5mTokens: 10,
				cacheCreationTokens: 50,
				cacheReadTokens: 900,
				inputTokens: 7,
				messageId: 'msg_1',
				model: 'claude-opus-4-7',
				outputTokens: 321,
				serviceTier: 'standard',
			})
		}
	})

	it('keeps the previous counters when a later update contains nulls or invalid numbers', () => {
		const reader = createUsageReader()
		reader.push(
			new TextEncoder().encode(
				stream +
					sse([
						{ type: 'message_delta', usage: { input_tokens: null, output_tokens: -1, service_tier: null } },
					]),
			),
		)
		expect(reader.result()).toMatchObject({ inputTokens: 7, outputTokens: 321, serviceTier: 'standard' })
	})

	it('has no result for a reply that never started a message', () => {
		const reader = createUsageReader()
		reader.push(new TextEncoder().encode(sse([{ error: { type: 'overloaded_error' }, type: 'error' }])))
		expect(reader.result()).toBeNull()
	})
})

describe(messageUsage, () => {
	it('keeps valid counts when optional details are null or outside their bounds', () => {
		const base = { id: 'm', model: 'claude' }
		expect(
			messageUsage({
				...base,
				usage: {
					cache_creation: null,
					cache_read_input_tokens: 500_000_001,
					input_tokens: 10,
					output_tokens: 8,
					service_tier: null,
				},
			}),
		).toMatchObject({ inputTokens: 10, outputTokens: 8, cacheReadTokens: 0 })
		expect(messageUsage({ ...base, usage: { input_tokens: null, output_tokens: 1.2 } })).toBeNull()
	})

	it('reads a reply that was not streamed', () => {
		expect(messageUsage({ id: 'msg_2', model: 'm', usage: { input_tokens: 3, output_tokens: 4 } })).toMatchObject({
			inputTokens: 3,
			messageId: 'msg_2',
			outputTokens: 4,
		})
		expect(messageUsage({ error: {} })).toBeNull()
	})
})

describe(accountLabel, () => {
	it('names the provider of a pooled ChatGPT or Grok account, not of a Claude one', () => {
		expect(accountLabel({ email: 'a@x.test', orgName: null, provider: 'claude' })).toBe('a@x.test')
		expect(accountLabel({ email: null, orgName: 'Org', provider: 'codex' })).toBe('ChatGPT · Org')
		expect(accountLabel({ email: null, orgName: null, provider: 'grok' })).toBeNull()
	})
})

describe(providerFor, () => {
	it('sends each model family to its own accounts', () => {
		expect(providerFor('claude-opus-4-7')).toBe('claude')
		expect(providerFor('gpt-5.6-sol')).toBe('codex')
		expect(providerFor('o3')).toBe('codex')
		expect(providerFor('grok-build-0.1')).toBe('grok')
		expect(providerFor('gemini-3')).toBeNull()
	})
})

describe(codexReading, () => {
	const nowMs = now.getTime()

	it('places each window by its length, whichever slot carries it', () => {
		const headers = new Headers({
			'x-codex-primary-reset-after-seconds': '3600',
			'x-codex-primary-used-percent': '80',
			'x-codex-primary-window-minutes': '10080',
			'x-codex-secondary-reset-at': String(later.getTime() / 1000),
			'x-codex-secondary-used-percent': '12.34',
			'x-codex-secondary-window-minutes': '300',
		})
		expect(codexReading(headers, nowMs)).toStrictEqual({
			fiveHourPct: 12.3,
			fiveHourResetsAt: later.toISOString(),
			sevenDayPct: 80,
			sevenDayResetsAt: new Date(nowMs + 3_600_000).toISOString(),
		})
	})

	it('reads nothing from a reply without Codex headers', () => {
		expect(codexReading(new Headers(), nowMs).fiveHourPct).toBeNull()
	})

	it('parks a refusing account until its full window resets, else for retry-after', () => {
		const full = new Headers({
			'retry-after': '5',
			'x-codex-primary-reset-after-seconds': '7200',
			'x-codex-primary-used-percent': '100',
			'x-codex-primary-window-minutes': '300',
		})
		expect(codexLimitedUntil(full, nowMs)).toBe(nowMs + 7_200_000)
		expect(codexLimitedUntil(new Headers({ 'retry-after': '5' }), nowMs)).toBe(nowMs + 5000)
	})
})

describe(createResponsesReader, () => {
	it('recognizes a terminal event even when the provider omits counters', () => {
		const reader = createResponsesReader()
		reader.push(new TextEncoder().encode('data: {"type":"response.failed","response":{"id":"r"}}\n\n'))
		expect(reader.terminalEvent()).toBeTruthy()
		expect(reader.result()).toBeNull()
	})

	const response = {
		id: 'resp_1',
		model: 'gpt-5.6-sol',
		output: [],
		usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 900 }, output_tokens: 50 },
	}

	it('books the closing response with cached input split from the rest', () => {
		const reader = createResponsesReader()
		const bytes = new TextEncoder().encode(
			sse([
				{ response: { ...response, usage: null }, type: 'response.created' },
				{ delta: 'usage', type: 'response.output_text.delta' },
				{ response, type: 'response.completed' },
			]),
		)
		// Split mid-event, as the network does.
		for (const part of [bytes.slice(0, 40), bytes.slice(40)]) {
			reader.push(part)
		}
		expect(reader.response()).toStrictEqual(response)
		expect(reader.result()).toMatchObject({
			cacheReadTokens: 900,
			inputTokens: 100,
			messageId: 'resp_1',
			outputTokens: 50,
		})
	})

	it('retains the last counters on an interrupted stream without faking a final response', () => {
		const reader = createResponsesReader()
		reader.push(
			new TextEncoder().encode(
				sse([
					{
						response: {
							...response,
							usage: { input_tokens: 20, input_tokens_details: null, output_tokens: null },
						},
						type: 'response.in_progress',
					},
				]),
			),
		)
		expect(reader.response()).toBeNull()
		expect(reader.result()).toMatchObject({ inputTokens: 20, messageId: 'resp_1', outputTokens: 0 })
	})

	it('reads a response that was not streamed', () => {
		expect(responseUsage(response)).toMatchObject({ inputTokens: 100, outputTokens: 50 })
		expect(responseUsage({ error: {} })).toBeNull()
	})
})
