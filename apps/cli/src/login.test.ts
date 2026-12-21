import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { DEFAULT_ENDPOINT } from './config.js'
import { loginToken, pairDevice, readDeviceToken } from './login.js'
import type { Store } from './types.js'

describe(readDeviceToken, () => {
	const pipe = (s: string) => Readable.from([s]) as NodeJS.ReadStream

	it('takes only the first line and accepts CRLF', async () => {
		await expect(readDeviceToken(pipe('uf_device-1\r\nignored\n'))).resolves.toBe('uf_device-1')
	})

	it.each(['', '\n', 'invalid token'])('rejects empty or malformed input', async value => {
		await expect(readDeviceToken(pipe(value))).rejects.toThrow('expected a device token')
	})
})

describe(pairDevice, () => {
	const host = 'https://other.example'
	const saved = () => ({ token: 'uf_work', accountTokens: { personal: 'uf_home' } }) as Store

	it('refuses an origin switch that names no token', () => {
		const store = saved()
		expect(() => pairDevice(store, host)).toThrow('needs its device token')
		expect(store).toStrictEqual(saved())
	})

	it('moves a named token to the new origin and drops the other bindings', () => {
		const store = saved()
		pairDevice(store, host, 'uf_work')
		expect(store).toStrictEqual({ accountTokens: undefined, endpoint: host, token: 'uf_work' })
	})

	it('clears every old binding in both directions', () => {
		const store = saved()
		pairDevice(store, host, 'uf_new', 'work')
		expect(store).toStrictEqual({ token: 'uf_new', accountTokens: { work: 'uf_new' }, endpoint: host })
		pairDevice(store, DEFAULT_ENDPOINT, 'uf_back')
		expect(store.endpoint).toBeUndefined()
		expect(store.accountTokens).toBeUndefined()
		expect(store.token).toBe('uf_back')
	})

	it('keeps other bindings on the same origin and on self-update', () => {
		const store = saved()
		pairDevice(store, DEFAULT_ENDPOINT, 'uf_other', 'work')
		pairDevice(store)
		expect(store.accountTokens).toStrictEqual({ personal: 'uf_home', work: 'uf_other' })
	})
})

describe('login arguments', () => {
	it('preserves ASCII double hyphens inside tokens and accepts options in either order', async () => {
		await expect(loginToken(['--endpoint', 'https://example.org', 'uf_a--b', '--only', 'all'])).resolves.toBe(
			'uf_a--b',
		)
		await expect(loginToken(['--only=all', '--token=uf_a--b'], 'uf_a--b')).resolves.toBe('uf_a--b')
		await expect(loginToken([])).resolves.toBeUndefined()
	})

	it.each(['—only', '–endpoint', '−endpoint', '-endpoint', 'uf_bad—token'])(
		'rejects %s before writing settings',
		async arg => {
			await expect(loginToken(arg.startsWith('uf_') ? [arg] : ['uf_device', arg, 'all'])).rejects.toThrow(
				/ASCII/u,
			)
		},
	)
})
