import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LimitsReport } from './claude-limits.js'
import { loadConfig } from './config.js'
import { detectOs } from './os.js'
import { RELEASE_VERSION } from './release.js'
import { updateStore } from './store.js'
import type { Config, Store } from './types.js'

// runOnce's offset handling is the one place in the collector that can destroy
// data: advancing past records the server never accepted loses them for good.
// These tests pin exactly which upload outcomes are allowed to advance.

const uploadBatch = vi.fn()
const postLimits = vi.fn()
vi.mock(import('./uploader.js'), () => ({ fetchGroupLimits: vi.fn(async () => null), postLimits, uploadBatch }))

const { reportLimitsOnce, runOnce } = await import('./collector.js')

function usageLine(uuid: string, tokens = 1): string {
	return `${JSON.stringify({
		message: {
			id: 'm',
			model: 'claude-x',
			usage: { input_tokens: tokens, output_tokens: 0 },
		},
		timestamp: '2026-01-01T00:00:00Z',
		type: 'assistant',
		uuid,
	})}\n`
}

/** A scan root holding one JSONL with `count` usage records. */
function fixture(count: number): { cfg: Config; logPath: string } {
	const dir = mkdtempSync(join(tmpdir(), 'uf-col-'))
	const projects = join(dir, 'projects')
	const logPath = join(projects, 'session.jsonl')
	mkdirSync(projects, { recursive: true })
	writeFileSync(logPath, Array.from({ length: count }, (_, i) => usageLine(`u${i}`)).join(''))
	return {
		cfg: {
			batchSize: 100,
			accountTokens: {},
			agentDir: null,
			logins: {},
			endpoint: 'https://usagefleet.com',
			desktopDir: null,
			jcodeDir: join(dir, 'jcode'),
			piDirs: [],
			pjDir: join(dir, 'pj'),
			projectsDir: projects,
			storePath: join(dir, 'config.json'),
			token: 'uf_t',
		},
		logPath,
	}
}

function savedOffset(cfg: Config, logPath: string): number | undefined {
	try {
		const store = JSON.parse(readFileSync(cfg.storePath, 'utf-8')) as Store
		return store.state.files[logPath]?.offset
	} catch {
		return undefined
	}
}

afterEach(() => {
	uploadBatch.mockReset()
	postLimits.mockReset()
	vi.unstubAllEnvs()
	vi.unstubAllGlobals()
	vi.useRealTimers()
})

describe('agent proxy status', () => {
	it.each(['agent', undefined] as const)(
		'reports device details without replaying proxy usage (scope %s)',
		async only => {
			const { cfg, logPath } = fixture(0)
			const agentDir = dirname(logPath)
			writeFileSync(
				logPath,
				`${JSON.stringify({ type: 'usage', provider: 'usagefleet', id: 'proxy-1', timestamp: Date.now() })}\n`,
			)
			const heartbeat = { nextAt: 0 }
			const scan = () =>
				runOnce({ ...cfg, projectsDir: null, agentDir, only }, undefined, new Map(), new Map(), heartbeat)
			uploadBatch.mockResolvedValue({ ok: true })
			vi.useFakeTimers()
			expect((await scan()).sent).toBe(0)
			expect(uploadBatch.mock.calls[0][0]).toStrictEqual({
				collectorVersion: RELEASE_VERSION,
				hostname: hostname(),
				os: detectOs(),
				records: [],
				sentAt: new Date().toISOString(),
			})
			await scan()
			expect(uploadBatch).toHaveBeenCalledOnce()
			vi.advanceTimersByTime(300_000)
			await scan()
			expect(uploadBatch).toHaveBeenCalledTimes(2)
		},
	)
})

describe('runOnce offset commitment', () => {
	it('advances only after the server accepts', async () => {
		const { cfg, logPath } = fixture(3)
		uploadBatch.mockResolvedValue({ accepted: 3, duplicates: 0, ok: true })

		const r = await runOnce(cfg)

		expect(r.sent).toBe(3)
		expect(r.dropped).toBe(0)
		expect(savedOffset(cfg, logPath)).toBeGreaterThan(0)
	})

	// The blocker this suite exists for: a device parked outside its plan gets a
	// 402, and advancing past it would delete that machine's usage permanently.
	it.each(['transient', 'auth', 'plan'] as const)(
		'keeps the offset on a %s failure so nothing is lost',
		async fatal => {
			const { cfg, logPath } = fixture(3)
			uploadBatch.mockResolvedValue({ fatal, ok: false })

			const r = await runOnce(cfg)

			expect(r.failed).toBeTruthy()
			expect(r.dropped).toBe(0)
			expect(savedOffset(cfg, logPath)).toBeUndefined()
		},
	)

	// The 402 flood this fixes: one line per cycle, not one per file, and no
	// pointless attempt on the remaining files that answer identically.
	it('reports a plan or transient wall once per cycle', async () => {
		const { cfg } = fixture(3)
		const lines: string[] = []
		uploadBatch.mockResolvedValue({ fatal: 'plan', ok: false })
		await runOnce(cfg, (_level, m) => lines.push(m))
		expect(lines).toHaveLength(1)
		expect(lines[0]).toContain("outside the account's device limit")

		lines.length = 0
		uploadBatch.mockResolvedValue({ fatal: 'transient', ok: false })
		await runOnce(cfg, (_level, m) => lines.push(m))
		expect(lines).toStrictEqual(['upload failed for 1 file · retrying next cycle'])
	})

	// A malformed record must cost one record, not the whole chunk it rode in on.
	it('bisects an invalid chunk and keeps every good record', async () => {
		const { cfg, logPath } = fixture(8)
		uploadBatch.mockImplementation(async (payload: { records: { uuid: string }[] }) =>
			payload.records.some(r => r.uuid === 'u5')
				? { fatal: 'invalid', ok: false }
				: { accepted: payload.records.length, duplicates: 0, ok: true },
		)

		const r = await runOnce(cfg)

		expect(r.sent).toBe(7)
		expect(r.dropped).toBe(1)
		expect(savedOffset(cfg, logPath)).toBeGreaterThan(0)
	})

	// A 400 on the envelope (an `os` the server's enum does not know) fails every
	// record. Bisecting that to the bottom would delete the whole batch for a bug
	// an upgrade fixes, so the split has to give up and keep the offset.
	it('stops bisecting when the server rejects the batch itself', async () => {
		const { cfg, logPath } = fixture(8)
		uploadBatch.mockResolvedValue({ fatal: 'invalid', ok: false })

		const r = await runOnce(cfg)

		expect(r.failed).toBeTruthy()
		expect(r.sent).toBe(0)
		// The offset is kept, so the records probed on the way down get retried.
		expect(r.dropped).toBe(0)
		expect(savedOffset(cfg, logPath)).toBeUndefined()
	})
})

// 2026-10-10: ~/.pi became a symlink to .dotfiles/.pi. The 2198 offsets kept under the old
// path never pruned (that path still exists) and doubled a 1 MB store rewritten every cycle.
describe('runOnce state pruning', () => {
	it('drops the offset of a file that is now scanned through another path', async () => {
		const { cfg, logPath } = fixture(1)
		const oldPath = join(dirname(dirname(logPath)), 'alias', 'session.jsonl')
		symlinkSync(dirname(logPath), dirname(oldPath))
		updateStore(cfg.storePath, store => {
			store.state.files[oldPath] = { inode: Number(statSync(logPath).ino), offset: 1 }
		})
		uploadBatch.mockResolvedValue({ accepted: 1, duplicates: 0, ok: true })

		await runOnce(cfg)

		expect(savedOffset(cfg, oldPath)).toBeUndefined()
		expect(savedOffset(cfg, logPath)).toBeGreaterThan(0)
	})
})

// 2026-10-09: two pi sessions on two Claude accounts both booked under whichever
// account the collector's login dir named last.
describe('runOnce pi account attribution', () => {
	const piMessage = (id: string) =>
		`${JSON.stringify({
			id,
			message: {
				provider: 'anthropic',
				responseId: `msg_${id}`,
				role: 'assistant',
				usage: { input: 1, output: 1 },
			},
			timestamp: '2026-10-09T07:00:00.000Z',
			type: 'message',
		})}\n`
	const accountEntry = (uuid: string) =>
		`${JSON.stringify({ customType: 'claude-account', data: { email: `${uuid}@x`, uuid }, id: uuid, type: 'custom' })}\n`

	it('books each pi record on the account its session was pinned to', async () => {
		const { cfg } = fixture(0)
		const claudeDir = mkdtempSync(join(tmpdir(), 'uf-acc-'))
		writeFileSync(join(claudeDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'acc-device' } }))
		vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir)
		const piDir = mkdtempSync(join(tmpdir(), 'uf-pi-'))
		const session = join(piDir, 'session.jsonl')
		writeFileSync(
			session,
			`{"type":"session","cwd":"/x"}\n${piMessage('a')}${accountEntry('acc-r')}${piMessage('b')}${accountEntry('acc-c')}${piMessage('c')}`,
		)
		const booked: [string | undefined, string[]][] = []
		uploadBatch.mockImplementation(async (payload: { accountExtId?: string; records: { uuid: string }[] }) => {
			booked.push([payload.accountExtId, payload.records.map(r => r.uuid)])
			return { accepted: payload.records.length, duplicates: 0, ok: true }
		})

		await runOnce({ ...cfg, piDirs: [piDir] })
		appendFileSync(session, piMessage('d'))
		await runOnce({ ...cfg, piDirs: [piDir] })

		expect(booked).toStrictEqual([
			['acc-device', ['pi:msg_a']],
			['acc-r', ['pi:msg_b']],
			['acc-c', ['pi:msg_c']],
			['acc-c', ['pi:msg_d']],
		])
	})
})

// jcode rewrites its session snapshot whole and folds its journal into it, so there is
// no append-only offset to keep: each message must still upload exactly once.
describe('runOnce jcode sessions', () => {
	const turn = (id: string, ms: number) => ({
		id,
		role: 'assistant',
		timestamp: new Date(ms).toISOString(),
		token_usage: { input_tokens: 1, output_tokens: 1 },
	})
	const journalLine = (...messages: object[]) =>
		`${JSON.stringify({ append_messages: messages, meta: { model: 'claude-x', provider_key: 'claude' } })}\n`

	it('uploads each turn once across snapshot, journal and later appends', async () => {
		const { cfg } = fixture(0)
		const jcodeDir = mkdtempSync(join(tmpdir(), 'uf-jcode-'))
		const snapshot = join(jcodeDir, 'session_owl_1_a.json')
		const journal = join(jcodeDir, 'session_owl_1_a.journal.jsonl')
		const t0 = Date.parse('2026-10-13T10:00:00Z')
		writeFileSync(
			snapshot,
			JSON.stringify({
				id: 'session_owl_1_a',
				messages: [turn('m1', t0)],
				model: 'claude-x',
				provider_key: 'claude',
			}),
		)
		// An interrupted checkpoint leaves m1 in both files.
		writeFileSync(journal, journalLine(turn('m1', t0), turn('m2', t0 + 1000)))
		const sent: string[][] = []
		uploadBatch.mockImplementation(async (payload: { records: { uuid: string }[] }) => {
			sent.push(payload.records.map(r => r.uuid))
			return { accepted: payload.records.length, duplicates: 0, ok: true }
		})

		await runOnce({ ...cfg, jcodeDir })
		await runOnce({ ...cfg, jcodeDir })
		appendFileSync(journal, journalLine(turn('m3', t0 + 2000)))
		await runOnce({ ...cfg, jcodeDir })

		expect(sent).toStrictEqual([['jcode:m1', 'jcode:m2'], ['jcode:m3']])
	})

	it('reads pj sessions as their own source', async () => {
		const { cfg } = fixture(0)
		const pjDir = mkdtempSync(join(tmpdir(), 'uf-pj-'))
		writeFileSync(join(pjDir, 'session_owl_1_a.journal.jsonl'), journalLine(turn('m1', Date.now())))
		writeFileSync(
			join(pjDir, 'session_owl_1_a.json'),
			JSON.stringify({ id: 'session_owl_1_a', provider_key: 'claude' }),
		)
		const sent: { source?: string; uuid: string }[] = []
		uploadBatch.mockImplementation(async (payload: { records: { source?: string; uuid: string }[] }) => {
			sent.push(...payload.records.map(({ source, uuid }) => ({ source, uuid })))
			return { accepted: payload.records.length, duplicates: 0, ok: true }
		})

		await runOnce({ ...cfg, pjDir })

		expect(sent).toStrictEqual([{ source: 'pj', uuid: 'pj:m1' }])
	})

	it('books turns on the login pj marks active, not the Claude Code one', async () => {
		const { cfg } = fixture(0)
		const claudeDir = mkdtempSync(join(tmpdir(), 'uf-acc-'))
		writeFileSync(join(claudeDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'acc-device' } }))
		vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir)
		const pjHome = mkdtempSync(join(tmpdir(), 'uf-pj-'))
		const pjDir = join(pjHome, 'sessions')
		mkdirSync(pjDir)
		writeFileSync(
			join(pjHome, 'auth.json'),
			JSON.stringify({
				active_anthropic_account: 'claude-fox',
				anthropic_accounts: [
					{ access: 'tok-otter', label: 'claude-otter' },
					{ access: 'tok-fox', label: 'claude-fox' },
				],
			}),
		)
		vi.stubGlobal('fetch', async (_url: string, init: { headers: Record<string, string> }) =>
			Response.json({
				account: { uuid: init.headers.authorization === 'Bearer tok-fox' ? 'acc-fox' : 'acc-otter' },
			}),
		)
		writeFileSync(join(pjDir, 'session_owl_1_a.journal.jsonl'), journalLine(turn('m1', Date.now())))
		writeFileSync(
			join(pjDir, 'session_owl_1_a.json'),
			JSON.stringify({ id: 'session_owl_1_a', provider_key: 'claude' }),
		)
		const booked: (string | undefined)[] = []
		uploadBatch.mockImplementation(async (payload: { accountExtId?: string; records: unknown[] }) => {
			booked.push(payload.accountExtId)
			return { accepted: payload.records.length, duplicates: 0, ok: true }
		})

		await runOnce({ ...cfg, pjDir })

		expect(booked).toStrictEqual(['acc-fox'])
	})
})

// 2026-10-06: a Windows login switch posted one account's 75% weekly reading under
// the other's uuid, and every real rise after it went unrecorded until reset.
describe('reportLimitsOnce account check', () => {
	function signedInAs(fileAccount: string, tokenOwner: string): Config {
		const dir = mkdtempSync(join(tmpdir(), 'uf-lim-'))
		writeFileSync(join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: fileAccount } }))
		writeFileSync(
			join(dir, '.credentials.json'),
			JSON.stringify({ claudeAiOauth: { accessToken: 'tok', expiresAt: Date.now() + 3_600_000 } }),
		)
		vi.stubEnv('CLAUDE_CONFIG_DIR', dir)
		vi.stubGlobal('fetch', async (url: string) =>
			Response.json(
				url.endsWith('/profile')
					? { account: { uuid: tokenOwner } }
					: { five_hour: { utilization: 54 }, seven_day: { utilization: 75 } },
			),
		)
		postLimits.mockResolvedValue('ok')
		return { ...fixture(0).cfg, storePath: join(dir, 'config.json') }
	}

	it('only scans and reports agent even with a signed-in Claude Code and explicit private paths', async () => {
		const { storePath } = signedInAs('private', 'private')
		const { logPath } = fixture(1)
		const agentDir = join(dirname(storePath), 'sessions')
		mkdirSync(agentDir)
		writeFileSync(
			join(agentDir, 'work.jsonl'),
			`${JSON.stringify({
				type: 'usage',
				provider: 'anthropic',
				id: 'm1',
				account: 'work',
				timestamp: Date.now(),
			})}\n`,
		)
		writeFileSync(
			join(dirname(storePath), 'accounts.json'),
			JSON.stringify({
				anthropic: [
					{
						type: 'oauth',
						name: 'work',
						accountId: 'work',
						access: 'work-token',
						refresh: 'r',
						expires: Date.now() + 60_000,
					},
				],
			}),
		)
		vi.stubEnv('USAGEFLEET_CONFIG', storePath)
		vi.stubEnv('USAGEFLEET_PROJECTS', dirname(logPath))
		vi.stubEnv('USAGEFLEET_AGENT', agentDir)
		updateStore(storePath, store => {
			store.only = 'agent'
			store.token = 'uf_work'
		})
		const cfg = loadConfig()
		expect(cfg).toMatchObject({ projectsDir: null, desktopDir: null, piDirs: [], jcodeDir: null, pjDir: null })
		uploadBatch.mockResolvedValue({ accepted: 1, duplicates: 0, ok: true })
		expect((await runOnce(cfg)).sent).toBe(1)
		expect(uploadBatch.mock.calls[0][0].accountExtId).toBe('work')
		expect(savedOffset(cfg, logPath)).toBeUndefined()
		expect((await reportLimitsOnce(cfg))?.account?.extId).toBe('work')
		expect(postLimits).toHaveBeenCalledOnce()
		expect(loadConfig().only).toBe('agent')
	})

	it('posts a reading whose token belongs to the signed-in account', async () => {
		await reportLimitsOnce(signedInAs('acc-a', 'acc-a'))
		expect(postLimits).toHaveBeenCalledOnce()
	})

	it('skips a reading whose token belongs to another account', async () => {
		await reportLimitsOnce(signedInAs('acc-a', 'acc-b'))
		expect(postLimits).not.toHaveBeenCalled()
	})

	// 2026-10-14: pj ran on claude-fox while Claude Code stayed on claude-otter, so fox's
	// reading went 4h stale and the dashboard showed it offline.
	it('also reports the login pj has active when it is another account', async () => {
		const cfg = signedInAs('acc-otter', 'acc-otter')
		const pjHome = mkdtempSync(join(tmpdir(), 'uf-pj-'))
		writeFileSync(
			join(pjHome, 'auth.json'),
			JSON.stringify({
				active_anthropic_account: 'claude-fox',
				anthropic_accounts: [{ access: 'tok-fox', label: 'claude-fox' }],
			}),
		)
		vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
			const fox = init.headers.authorization === 'Bearer tok-fox'
			return Response.json(
				url.endsWith('/profile')
					? { account: { uuid: fox ? 'acc-fox' : 'acc-otter' } }
					: { five_hour: { utilization: fox ? 48 : 6 }, seven_day: { utilization: fox ? 69 : 60 } },
			)
		})

		await reportLimitsOnce({ ...cfg, jcodeDir: null, pjDir: join(pjHome, 'sessions') })

		const posted = postLimits.mock.calls.map(([report]: [LimitsReport]) => [
			report.account?.extId,
			report.fiveHourPct,
			report.sevenDayPct,
		])
		expect(posted).toStrictEqual([
			['acc-otter', 6, 60],
			['acc-fox', 48, 69],
		])
		expect((JSON.parse(readFileSync(cfg.storePath, 'utf-8')) as Store).logins).toStrictEqual({ pj: 'acc-fox' })
	})

	// 2026-10-18: the agent ran on rokartur while Claude Code's login stayed on claudescom,
	// so rokartur's fleet read two days stale and the dashboard showed the collector offline.
	it('also reports every Claude login the agent CLI has saved', async () => {
		const cfg = signedInAs('acc-otter', 'acc-otter')
		const agentHome = mkdtempSync(join(tmpdir(), 'uf-agent-'))
		const oauth = (name: string, accountId: string, expires: number) => ({
			access: `tok-${name}`,
			accountId,
			expires,
			name,
			refresh: 'r',
			type: 'oauth',
		})
		writeFileSync(
			join(agentHome, 'accounts.json'),
			JSON.stringify({
				anthropic: [
					{ key: 'sk', name: 'api', type: 'api_key' },
					oauth('otter', 'acc-otter', Date.now() + 3_600_000),
					oauth('stale', 'acc-stale', Date.now() - 1000),
					oauth('fox', 'acc-fox', Date.now() + 3_600_000),
				],
			}),
		)
		vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
			const fox = init.headers.authorization === 'Bearer tok-fox'
			return Response.json(
				url.endsWith('/profile')
					? { account: { uuid: 'acc-otter' } }
					: { five_hour: { utilization: fox ? 48 : 6 }, seven_day: { utilization: fox ? 69 : 60 } },
			)
		})

		await reportLimitsOnce({ ...cfg, agentDir: join(agentHome, 'sessions'), jcodeDir: null, pjDir: null })

		const posted = postLimits.mock.calls.map(([report]: [LimitsReport]) => [
			report.account?.extId,
			report.fiveHourPct,
			report.sevenDayPct,
		])
		expect(posted).toStrictEqual([
			['acc-otter', 6, 60],
			['acc-fox', 48, 69],
		])
	})

	// 2026-11: the agent's claude-N-pro logins showed as "Unidentified account": accounts.json has no email.
	it('labels an agent login with the email its token profile names', async () => {
		const cfg = signedInAs('acc-otter', 'acc-otter')
		const agentHome = mkdtempSync(join(tmpdir(), 'uf-agent-'))
		writeFileSync(
			join(agentHome, 'accounts.json'),
			JSON.stringify({
				anthropic: [
					{
						access: 'tok-fox',
						accountId: 'acc-fox',
						expires: Date.now() + 3_600_000,
						name: 'fox',
						type: 'oauth',
					},
				],
			}),
		)
		const profiles: Record<string, object> = {
			'Bearer tok': { account: { uuid: 'acc-otter' } },
			'Bearer tok-fox': {
				account: { email: 'fox@example.com', uuid: 'acc-fox' },
				organization: { name: 'Fox Org' },
			},
		}
		vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) =>
			Response.json(
				url.endsWith('/profile')
					? profiles[init.headers.authorization]
					: { five_hour: { utilization: 1 }, seven_day: { utilization: 2 } },
			),
		)

		await reportLimitsOnce({ ...cfg, agentDir: join(agentHome, 'sessions'), jcodeDir: null, pjDir: null })

		expect(postLimits.mock.calls.at(-1)?.[0].account).toStrictEqual({
			email: 'fox@example.com',
			extId: 'acc-fox',
			org: 'Fox Org',
		})
	})

	it('also reports the login pi keeps in its auth.json, unless it has expired', async () => {
		const cfg = signedInAs('acc-otter', 'acc-otter')
		const piFresh = mkdtempSync(join(tmpdir(), 'uf-pi-'))
		const piStale = mkdtempSync(join(tmpdir(), 'uf-pi-'))
		const auth = (access: string, expires: number) =>
			JSON.stringify({ anthropic: { access, expires, refresh: 'r', type: 'oauth' } })
		writeFileSync(join(piFresh, 'auth.json'), auth('tok-fox', Date.now() + 3_600_000))
		writeFileSync(join(piStale, 'auth.json'), auth('tok-stale', Date.now() - 1000))
		vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
			const fox = init.headers.authorization === 'Bearer tok-fox'
			return Response.json(
				url.endsWith('/profile')
					? { account: { uuid: fox ? 'acc-fox' : 'acc-otter' } }
					: { five_hour: { utilization: fox ? 48 : 6 }, seven_day: { utilization: fox ? 69 : 60 } },
			)
		})

		await reportLimitsOnce({
			...cfg,
			jcodeDir: null,
			piDirs: [join(piFresh, 'sessions'), join(piStale, 'sessions')],
			pjDir: null,
		})

		const posted = postLimits.mock.calls.map(([report]: [LimitsReport]) => [
			report.account?.extId,
			report.fiveHourPct,
			report.sevenDayPct,
		])
		expect(posted).toStrictEqual([
			['acc-otter', 6, 60],
			['acc-fox', 48, 69],
		])
		expect((JSON.parse(readFileSync(cfg.storePath, 'utf-8')) as Store).logins).toStrictEqual({ pi: 'acc-fox' })
	})

	// 2026-10-28: a Mac Studio running only the agent warned every cycle about a long-dead Claude Code login.
	it('does not warn about a missing Claude Code login when another login reports', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'uf-lim-'))
		vi.stubEnv('CLAUDE_CONFIG_DIR', dir)
		vi.stubEnv('ANTHROPIC_API_KEY', '')
		const agentHome = mkdtempSync(join(tmpdir(), 'uf-agent-'))
		writeFileSync(
			join(agentHome, 'accounts.json'),
			JSON.stringify({
				anthropic: [
					{ access: 'tok-fox', accountId: 'acc-fox', expires: Date.now() + 3_600_000, type: 'oauth' },
				],
			}),
		)
		vi.stubGlobal('fetch', async () =>
			Response.json({ five_hour: { utilization: 48 }, seven_day: { utilization: 69 } }),
		)
		postLimits.mockResolvedValue('ok')
		const log = vi.fn()

		await reportLimitsOnce(
			{
				...fixture(0).cfg,
				agentDir: join(agentHome, 'sessions'),
				jcodeDir: null,
				pjDir: null,
				storePath: join(dir, 'c.json'),
			},
			log,
		)

		expect(log).not.toHaveBeenCalled()
		expect(postLimits).toHaveBeenCalledOnce()
	})

	// Each save rewrites the whole store, ~0.5 MB of offsets, and this runs every minute.
	it('rewrites the store for an unchanged reading only to refresh its age', async () => {
		vi.useFakeTimers({ toFake: ['Date'] })
		const cfg = signedInAs('acc-a', 'acc-a')
		await reportLimitsOnce(cfg)
		const written = statSync(cfg.storePath).ino

		vi.advanceTimersByTime(60_000)
		await reportLimitsOnce(cfg)
		expect(statSync(cfg.storePath).ino).toBe(written)

		vi.advanceTimersByTime(10 * 60_000)
		await reportLimitsOnce(cfg)
		expect(statSync(cfg.storePath).ino).not.toBe(written)
	})
})
