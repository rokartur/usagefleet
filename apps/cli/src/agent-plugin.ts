import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { writeFileAtomic } from './atomic-write.js'
import { step, tilde, warn } from './ui.js'

/** The agent CLI guards prompts with its bundled `usagefleet` plugin, which reads each
 *  session's Claude account from the agent itself. usagefleet only keeps it installed
 *  and enabled, the way it keeps the Claude hook in place. */
const PLUGIN = 'usagefleet'

const agentHome = () => join(homedir(), '.agents')

/** A failed install is tried once per run: every watch tick reinstalls the guards. */
let installFailed = false

/** Skips machines without the agent CLI (no `~/.agents`). */
export function installAgentPlugin(): void {
	if (!existsSync(agentHome())) {
		return
	}
	if (!existsSync(join(agentHome(), 'plugins', PLUGIN, 'plugin.json')) && !installFailed) {
		const agent = agentBinary()
		try {
			if (!agent) {
				throw new Error('no `agent` binary on PATH or in ~/.local/bin')
			}
			execFileSync(agent, ['plugin', 'install', PLUGIN], { stdio: 'ignore', timeout: 30_000 })
			console.log(step('hook', `agent prompt guard · ${tilde(join(agentHome(), 'plugins', PLUGIN))}`))
		} catch (error) {
			installFailed = true
			console.log(warn('hook', `agent plugin install failed · ${(error as Error).message}`))
		}
	}
	enablePlugin(join(agentHome(), 'settings.json'))
}

/** Drops the plugin from `disabled_plugins`, which would switch the guard off. */
export function withPluginEnabled(settings: Record<string, unknown>): Record<string, unknown> {
	const disabled = settings.disabled_plugins
	if (!Array.isArray(disabled) || !disabled.includes(PLUGIN)) {
		return settings
	}
	return { ...settings, disabled_plugins: disabled.filter(name => name !== PLUGIN) }
}

function enablePlugin(path: string): void {
	let settings: Record<string, unknown>
	try {
		settings = JSON.parse(readFileSync(path, 'utf-8'))
	} catch {
		return // no settings yet, or a file the agent itself would reject
	}
	const next = withPluginEnabled(settings)
	if (next !== settings) {
		writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`)
		console.log(step('hook', `agent prompt guard enabled · ${tilde(path)}`))
	}
}

export function uninstallAgentPlugin(): void {
	const agent = agentBinary()
	if (!agent || !existsSync(join(agentHome(), 'plugins', PLUGIN))) {
		return
	}
	try {
		execFileSync(agent, ['plugin', 'remove', PLUGIN], { stdio: 'ignore', timeout: 30_000 })
		console.log(step('removed', 'agent prompt guard'))
	} catch {
		/* best-effort, like the other guards */
	}
}

/** launchd and systemd hand the service a bare PATH, so the installer's default spot is checked too. */
function agentBinary(): string | null {
	const name = process.platform === 'win32' ? 'agent.exe' : 'agent'
	const dirs = [...(process.env.PATH ?? '').split(delimiter), join(homedir(), '.local', 'bin')]
	for (const dir of dirs) {
		if (isAbsolute(dir) && existsSync(join(dir, name))) {
			return join(dir, name)
		}
	}
	return null
}
