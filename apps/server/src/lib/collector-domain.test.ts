import { afterEach, expect, test, vi } from 'vitest'
import { batchAccount } from '../modules/v1/usage'
import { acceptsEmail, visibleAccount } from './collector-domain'

const device = { userId: 'owner', claudeAccountId: 'last-login' }
afterEach(() => {
	vi.unstubAllEnvs()
})

test('preserves older collectors and unidentified readings by default', async () => {
	vi.stubEnv('COLLECTOR_ACCOUNT_DOMAIN', '')
	expect(acceptsEmail(null)).toBeTruthy()
	expect(visibleAccount()).toBeUndefined()
	await expect(batchAccount(device)).resolves.toBe('last-login')
})

test('requires an exact domain and never assigns unidentified usage to the last login', async () => {
	vi.stubEnv('COLLECTOR_ACCOUNT_DOMAIN', ' Example.com ')
	expect(acceptsEmail('work@EXAMPLE.COM')).toBeTruthy()
	for (const email of [
		null,
		undefined,
		'x@sub.example.com',
		'x@otherexample.com',
		'x@example.com.org',
		'x@y@example.com',
		'@example.com',
	]) {
		expect(acceptsEmail(email)).toBeFalsy()
	}
	expect(visibleAccount()).toBeDefined()
	await expect(batchAccount(device)).resolves.toBeNull()
})
