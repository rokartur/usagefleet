import { describe, expect, it } from 'vitest'
import { withPluginEnabled } from './agent-plugin.js'

describe(withPluginEnabled, () => {
	it('drops only usagefleet from disabled_plugins and keeps every other setting', () => {
		const settings = { disabled_plugins: ['usagefleet', 'other'], model: 'x' }
		expect(withPluginEnabled(settings)).toStrictEqual({ disabled_plugins: ['other'], model: 'x' })
	})

	it('returns the same object when there is nothing to enable, so nothing is rewritten', () => {
		const settings = { disabled_plugins: ['other'] }
		expect(withPluginEnabled(settings)).toBe(settings)
		const empty = {}
		expect(withPluginEnabled(empty)).toBe(empty)
	})
})
