import { afterEach, describe, expect, it, vi } from 'vitest'
import { isHosted } from './site'

afterEach(() => {
	vi.unstubAllEnvs()
})

describe(isHosted, () => {
	it('is the hosted service only on its own origin', () => {
		vi.stubEnv('BETTER_AUTH_URL', 'https://usagefleet.com/')
		expect(isHosted()).toBeTruthy()
		vi.stubEnv('BETTER_AUTH_URL', 'https://fleet.example.com')
		expect(isHosted()).toBeFalsy()
	})
})
