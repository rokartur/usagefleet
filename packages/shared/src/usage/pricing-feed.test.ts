import { describe, expect, it } from 'vitest'
import { parsePriceFeed } from './pricing'

describe(parsePriceFeed, () => {
	const sonnet = { input_cost_per_token: 3e-6, litellm_provider: 'anthropic', output_cost_per_token: 15e-6 }

	it('reads list prices per million tokens and fills the cache rates the feed leaves out', () => {
		const prices = parsePriceFeed({
			'claude-sonnet-4-5': sonnet,
			'xai/Grok-4': { ...sonnet, cache_read_input_token_cost: 7.5e-7, litellm_provider: 'xai' },
		})
		const price = prices.get('claude-sonnet-4-5')
		expect(price).toMatchObject({ cacheWrite: 6, input: 3, output: 15 })
		expect(price?.cacheRead).toBeCloseTo(0.3)
		expect(prices.get('grok-4')?.cacheRead).toBeCloseTo(0.75)
	})

	it('drops an entry whose price no model has, instead of weighting every split by it', () => {
		const prices = parsePriceFeed({
			free: { ...sonnet, input_cost_per_token: 0 },
			huge: { ...sonnet, output_cost_per_token: 1 },
			negative: { ...sonnet, cache_read_input_token_cost: -1e-6 },
			notANumber: { ...sonnet, input_cost_per_token: Number.NaN },
			other: { ...sonnet, litellm_provider: 'bedrock' },
			text: { ...sonnet, cache_creation_input_token_cost_above_1hr: '6e-6' },
			[`long-${'x'.repeat(200)}`]: sonnet,
			empty: null,
		})
		expect(prices.size).toBe(0)
	})

	it('reads nothing from a body that is no map, and stops at the model ceiling', () => {
		expect(parsePriceFeed('{}').size).toBe(0)
		expect(parsePriceFeed(null).size).toBe(0)
		const many = Object.fromEntries(Array.from({ length: 6000 }, (_, i) => [`m${i}`, sonnet]))
		expect(parsePriceFeed(many).size).toBe(5000)
	})
})
