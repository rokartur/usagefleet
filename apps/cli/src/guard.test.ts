import { describe, expect, it, vi } from 'vitest'
import { blockMessage, runGuard } from './guard.js'

const { loadConfig } = vi.hoisted(() => ({ loadConfig: vi.fn() }))

vi.mock(import('./config.js'), () => ({
	limitsUrl: (origin: string, extId: string | null | undefined) => `${origin}/api/v1/limits?account=${extId}`,
	loadConfig,
	tokenFor: (_cfg: unknown, extId: string | null | undefined) => `token-${extId}`,
}))

describe(runGuard, () => {
	it('ignores a cached non-agent hook without contacting the server', async () => {
		loadConfig.mockReturnValue({ only: 'agent' })
		const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ blocked: true }))
		await expect(runGuard()).resolves.toBe(0)
		expect(fetch).not.toHaveBeenCalled()
		fetch.mockRestore()
	})

	it('blocks when the hook runs without a device token', async () => {
		loadConfig.mockImplementation(() => {
			throw new Error('USAGEFLEET_TOKEN is not set')
		})
		const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
		await expect(runGuard()).resolves.toBe(2)
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining('usagefleet login'))
		stderr.mockRestore()
	})

	it("asks about the account pi is signed into, with that account's token", async () => {
		loadConfig.mockReturnValue({ endpoint: 'http://127.0.0.1:9', logins: { pi: 'pi-account' } })
		const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ blocked: true }))
		const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
		await expect(runGuard('pi')).resolves.toBe(2)
		expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:9/api/v1/limits?account=pi-account', {
			headers: { 'x-api-key': 'token-pi-account' },
			redirect: 'error',
			signal: expect.any(AbortSignal),
		})
		fetch.mockRestore()
		stderr.mockRestore()
	})
})

describe(blockMessage, () => {
	it('blocks only on an explicit blocked:true', () => {
		expect(blockMessage({ blocked: true, blockedPct: 118.4, blockedWindow: 'session' })).toContain(
			'118.4% of its 5h budget',
		)
		expect(blockMessage({ blocked: true, blockedPct: 104, blockedWindow: 'weekly' })).toContain(
			'104% of its weekly budget',
		)
		expect(
			blockMessage({ blocked: true, blockedModel: 'Fable', blockedPct: 101, blockedWindow: 'weekly' }),
		).toContain('101% of its Fable weekly budget')
	})

	it('prints a group name as plain text, without the escape sequences it may carry', () => {
		const msg = blockMessage({
			blocked: true,
			blockedModel: 'Fa\u0007ble',
			group: 'ops\u001B[2J\u001B]0;x\u0007\r\n',
		})
		expect(msg).toContain('"ops[2J]0;x" has used 100% of its Fable 5h budget')
		// oxlint-disable-next-line no-control-regex -- the assertion is that none are left
		expect(msg).not.toMatch(/[\u0000-\u001F\u007F-\u009F]/)
	})

	// Fail-open is the whole safety property: a tracker outage, an old server, or
	// a junk response must never stop someone from prompting.
	it('fails open on anything that is not an explicit block', () => {
		for (const view of [
			{},
			{ blocked: false },
			{ blockedPct: 250 },
			{ blockedWindow: 'session' as const },
			JSON.parse('{"blocked":"true"}'),
		]) {
			expect(blockMessage(view)).toBeNull()
		}
	})

	it('names the group and the reset time when the server sent them', () => {
		const msg = blockMessage({
			blocked: true,
			blockedUntil: '2026-01-01T12:00:00.000Z',
			blockedWindow: 'session',
			group: 'Backend',
		})
		expect(msg).toContain('"Backend"')
		expect(msg).toContain('Resets ')
	})

	it('omits the reset when it is missing or unparseable', () => {
		expect(blockMessage({ blocked: true, blockedUntil: 'not-a-date' })).not.toContain('Resets')
		expect(blockMessage({ blocked: true, blockedUntil: null })).not.toContain('Resets')
	})
})
