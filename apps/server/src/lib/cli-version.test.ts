import { afterEach, describe, expect, it, vi } from 'vitest'
import { cliVersion } from './cli-version'

const HOUR = 3_600_000
let clock = Date.parse('2026-03-10T12:00:00Z')

afterEach(() => {
	vi.unstubAllGlobals()
	vi.useRealTimers()
})

/** Moves the clock and lets a background check finish. */
async function advance(ms: number) {
	clock += ms
	vi.setSystemTime(clock)
	await new Promise(resolve => {
		setTimeout(resolve, 0)
	})
}

function npm(...answers: (string | null)[]) {
	const fetchMock = vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>(async () => {
		const version = answers.shift()
		if (version === null || version === undefined) {
			throw new TypeError('offline')
		}
		return Response.json({ version })
	})
	vi.stubGlobal('fetch', fetchMock)
	return fetchMock
}

describe(cliVersion, () => {
	it('waits for npm once, then refreshes a six-hour-old version without making a request wait', async () => {
		vi.useFakeTimers({ now: clock, toFake: ['Date'] })
		const fetchMock = npm('2.0.1', '2.0.2')
		const cli = { fallback: '1.0.0', npm: 'pkg-fresh' }
		await expect(cliVersion(cli)).resolves.toBe('2.0.1')
		await advance(HOUR)
		await expect(cliVersion(cli)).resolves.toBe('2.0.1')
		expect(fetchMock).toHaveBeenCalledOnce()
		await advance(6 * HOUR)
		// The stale value answers this request while the check runs behind it.
		await expect(cliVersion(cli)).resolves.toBe('2.0.1')
		await advance(0)
		await expect(cliVersion(cli)).resolves.toBe('2.0.2')
		expect(fetchMock).toHaveBeenCalledTimes(2)
	})

	it('keeps the fallback while npm is down and asks again within minutes, not hours', async () => {
		vi.useFakeTimers({ now: clock, toFake: ['Date'] })
		const fetchMock = npm(null, '3.1.0')
		const cli = { fallback: '3.0.0', npm: 'pkg-down' }
		await expect(cliVersion(cli)).resolves.toBe('3.0.0')
		await advance(5 * 60_000)
		await cliVersion(cli)
		await advance(0)
		await expect(cliVersion(cli)).resolves.toBe('3.1.0')
		expect(fetchMock).toHaveBeenCalledTimes(2)
	})

	it('refuses an answer that is no plain version, since it goes into headers', async () => {
		npm('1.0.0\r\nx-evil: 1')
		await expect(cliVersion({ fallback: '1.0.0', npm: 'pkg-junk' })).resolves.toBe('1.0.0')
	})

	it('checks again when forced, at most once a minute', async () => {
		vi.useFakeTimers({ now: clock, toFake: ['Date'] })
		const fetchMock = npm('4.0.0', '4.0.1', '4.0.2')
		const cli = { fallback: '1.0.0', npm: 'pkg-force' }
		await cliVersion(cli)
		await advance(30_000)
		await expect(cliVersion(cli, { force: true })).resolves.toBe('4.0.0')
		await advance(31_000)
		await expect(cliVersion(cli, { force: true })).resolves.toBe('4.0.1')
		expect(fetchMock).toHaveBeenCalledTimes(2)
	})
})
