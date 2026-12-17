import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { installAgentPlugin } from './agent-plugin.js'
import { piGuardPath } from './pi-hook.js'
import { installGuards, removeOtherGuards } from './service.js'

vi.mock(import('./agent-plugin.js'), () => ({ installAgentPlugin: vi.fn(), uninstallAgentPlugin: vi.fn() }))
vi.mock(import('node:os'), async original => ({ ...(await original()), homedir: vi.fn() }))

test('removes only UsageFleet guards and keeps subsequent watch ticks scoped to agent', () => {
	const home = mkdtempSync(join(tmpdir(), 'uf-guards-'))
	vi.mocked(homedir).mockReturnValue(home)
	vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'))
	vi.stubEnv('PI_CODING_AGENT_DIR', join(home, '.pi', 'agent'))
	try {
		for (const dir of ['.claude', '.pi/agent', '.jcode', '.pj']) {
			mkdirSync(join(home, dir), { recursive: true })
		}
		const settings = join(home, '.claude', 'settings.json')
		const original = { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'my-hook' }] }] } }
		writeFileSync(settings, JSON.stringify(original))
		const program = process.argv
		process.argv = ['node', '/usagefleet/dist/index.js']
		try {
			installGuards()
		} finally {
			process.argv = program
		}
		expect(existsSync(piGuardPath())).toBeTruthy()
		expect(readFileSync(settings, 'utf-8')).toContain('usagefleet')
		removeOtherGuards()
		installGuards('agent')
		expect(installAgentPlugin).toHaveBeenCalledTimes(2)
		expect(JSON.parse(readFileSync(settings, 'utf-8'))).toStrictEqual(original)
		expect(existsSync(piGuardPath())).toBeFalsy()
		for (const dir of ['.jcode', '.pj']) {
			expect(readFileSync(join(home, dir, 'config.toml'), 'utf-8')).not.toContain('usagefleet')
		}
	} finally {
		vi.unstubAllEnvs()
		vi.restoreAllMocks()
	}
})
