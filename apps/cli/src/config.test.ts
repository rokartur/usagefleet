import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
	endpoint,
	flagOff,
	limitsUrl,
	loadConfig,
	parseEndpoint,
	positiveNumber,
	resolvePiDirs,
	tokenFor,
	updateIntervalSeconds,
} from './config.js'

const realEnv = { ...process.env }
afterEach(() => {
	process.env = { ...realEnv }
})

/** Points the CLI at a scratch config file holding `store`. */
function withStore(store: Record<string, unknown>): void {
	const path = join(mkdtempSync(join(tmpdir(), 'uf-config-')), 'config.json')
	writeFileSync(path, JSON.stringify(store))
	process.env.USAGEFLEET_CONFIG = path
	delete process.env.USAGEFLEET_TOKEN
}

describe(endpoint, () => {
	it('is the hosted server until login stores another', () => {
		withStore({ token: 't' })
		expect(endpoint()).toBe('https://usagefleet.com')
		withStore({ endpoint: 'https://usage.example.com', token: 't' })
		expect(endpoint()).toBe('https://usage.example.com')
		expect(limitsUrl(loadConfig().endpoint, 'acc 1')).toBe(
			'https://usage.example.com/api/v1/limits?account=acc%201',
		)
	})

	it('cannot be moved by an env var', () => {
		withStore({ token: 't' })
		process.env.USAGEFLEET_ENDPOINT = 'https://evil.test'
		expect(endpoint()).toBe('https://usagefleet.com')
	})
})

describe(parseEndpoint, () => {
	it('keeps only the origin of an http(s) URL', () => {
		expect(parseEndpoint('https://usage.example.com/dashboard?x=1')).toBe('https://usage.example.com')
		expect(parseEndpoint('http://10.0.0.5:3000/')).toBe('http://10.0.0.5:3000')
	})

	it('refuses anything else', () => {
		expect(parseEndpoint('usage.example.com')).toBeNull()
		expect(parseEndpoint('file:///etc/passwd')).toBeNull()
		expect(parseEndpoint('ftp://usage.example.com')).toBeNull()
	})
})

describe(loadConfig, () => {
	it('still requires a token', () => {
		withStore({})
		expect(() => loadConfig()).toThrow(/USAGEFLEET_TOKEN/)
	})

	// `login <token>` reaches loadConfig by setting this var, so env outranking the
	// file is what makes an explicit token win over a stale store. Flip this
	// precedence and `login <new>` silently keeps the old one.
	it('prefers env over the config file', () => {
		withStore({ token: 'uf_old' })
		process.env.USAGEFLEET_TOKEN = 'uf_new'
		expect(loadConfig()).toMatchObject({ token: 'uf_new' })
	})

	it('reads batch from the file, env winning, server cap enforced', () => {
		withStore({ batch: 250, token: 't' })
		expect(loadConfig().batchSize).toBe(250)
		process.env.USAGEFLEET_BATCH = '10'
		expect(loadConfig().batchSize).toBe(10)
		process.env.USAGEFLEET_BATCH = '9999'
		expect(loadConfig().batchSize).toBe(1000)
	})
})

describe(tokenFor, () => {
	it('reports each Claude account with the token bound to it, even under an env token', () => {
		withStore({ accountTokens: { 'gmail-uuid': 'uf_personal' }, token: 'uf_work' })
		process.env.USAGEFLEET_TOKEN = 'uf_work'
		const cfg = loadConfig()
		expect(tokenFor(cfg, 'gmail-uuid')).toBe('uf_personal')
		expect(tokenFor(cfg, 'work-uuid')).toBe('uf_work')
		expect(tokenFor(cfg, null)).toBe('uf_work')
	})
})

describe(positiveNumber, () => {
	it('prefers a usable env value, then the file, then nothing', () => {
		expect(positiveNumber('30', 60)).toBe(30)
		expect(positiveNumber('', 60)).toBe(60) // empty env counts as unset
		expect(positiveNumber()).toBeNull()
	})

	it('skips junk instead of trusting it', () => {
		expect(positiveNumber('abc', 60)).toBe(60)
		expect(positiveNumber('0', 60)).toBe(60)
		expect(positiveNumber('abc', -5)).toBeNull()
	})
})

describe(updateIntervalSeconds, () => {
	it('uses the faster default only for a nonblank token or its service hint', () => {
		expect(updateIntervalSeconds(undefined, {})).toBe(21_600)
		expect(updateIntervalSeconds(undefined, { GITHUB_TOKEN: '  ' })).toBe(21_600)
		expect(updateIntervalSeconds(undefined, { GITHUB_TOKEN: 'example' })).toBe(300)
		expect(updateIntervalSeconds(undefined, { USAGEFLEET_FAST_UPDATES: '1' })).toBe(300)
	})

	it('keeps explicit intervals ahead of the default and enforces the minimum', () => {
		const env = { GITHUB_TOKEN: 'example' }
		expect(updateIntervalSeconds(900, env)).toBe(900)
		expect(updateIntervalSeconds(900, { ...env, USAGEFLEET_UPDATE_INTERVAL: '120' })).toBe(120)
		expect(updateIntervalSeconds(10, env)).toBe(60)
	})
})

describe(flagOff, () => {
	it('env wins over the file key in either direction', () => {
		expect(flagOff('0')).toBeTruthy()
		expect(flagOff('OFF', true)).toBeTruthy()
		expect(flagOff('1', false)).toBeFalsy()
	})

	it('falls back to `false` in the file, defaulting to on', () => {
		expect(flagOff('', false)).toBeTruthy() // empty env counts as unset
		expect(flagOff()).toBeFalsy()
	})
})

describe(resolvePiDirs, () => {
	it('disables on off/0', () => {
		expect(resolvePiDirs('off', '/x')).toStrictEqual([])
		expect(resolvePiDirs('0', '/x')).toStrictEqual([])
	})

	it('splits a comma-separated env list and trims', () => {
		expect(resolvePiDirs('/a, /b ,/a')).toStrictEqual(['/a', '/b'])
	})

	it("takes the config file's string or array when env is unset", () => {
		expect(resolvePiDirs(undefined, '/a')).toStrictEqual(['/a'])
		expect(resolvePiDirs(undefined, ['/a', '/b'])).toStrictEqual(['/a', '/b'])
	})

	it('falls back to the auto-detected defaults', () => {
		expect(resolvePiDirs().length).toBeGreaterThan(0)
	})
})
