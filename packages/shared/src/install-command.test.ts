import { describe, expect, it } from 'vitest'
import { installCommands } from './install-command'

describe(installCommands, () => {
	it('names no endpoint on the hosted server', () => {
		expect(installCommands('uf_abc', 'https://usagefleet.com')[0].command).toBe(
			'npm i -g @usagefleet/cli && usagefleet login uf_abc',
		)
	})

	it('points the collector at a self-hosted server', () => {
		expect(installCommands('uf_abc', 'https://usage.example.com')[1].command).toBe(
			'npm i -g @usagefleet/cli; usagefleet login uf_abc --endpoint https://usage.example.com',
		)
	})
})
