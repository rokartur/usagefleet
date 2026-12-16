#!/usr/bin/env node
import { detectClaudeAccount } from './claude-account.js'
import { detectClaudeCreds } from './claude-creds.js'
import { reportLimitsOnce, runOnce } from './collector.js'
import { commands, completionScript, installCompletions, removeCompletions, shells, suggest } from './completion.js'
import type { Shell } from './completion.js'
import { DEFAULT_ENDPOINT, endpoint, loadConfig, parseEndpoint, positiveNumber, tokenFor } from './config.js'
import { runGuard } from './guard.js'
import { loadNotifyConfig } from './notifier.js'
import { sendNotification } from './notify.js'
import { detectOs } from './os.js'
import { RELEASE_VERSION } from './release.js'
import type { DirCache } from './scanner.js'
import { installGuards, isServiceProcess, serviceStatus } from './service.js'
import type { ServiceStatus } from './service.js'
import { readStore, storePath, updateStore } from './store.js'
import {
	ago,
	bar,
	blue,
	dim,
	fail,
	green,
	header,
	hint,
	host,
	line,
	note,
	pct,
	row,
	state as stateLine,
	step,
	tilde,
	warn,
	yellow,
} from './ui.js'
import type { Log } from './ui.js'
import { checkForUpdate } from './update.js'

function flag(name: string): string | undefined {
	const prefix = `--${name}`
	const args = process.argv
	for (let i = 0; i < args.length; i++) {
		const a = args[i]
		if (a === prefix) {
			const next = args[i + 1]
			// don't swallow a following option as this flag's value
			return next !== undefined && !next.startsWith('--') ? next : undefined
		}
		if (a.startsWith(`${prefix}=`)) {
			return a.slice(prefix.length + 1)
		}
	}
	return undefined
}

/** "5h ██░░░░░░░░   2.4% · weekly ████░░░░░░  13.0%" — the shared limits line.
 *  Bars are plain characters, so they survive a service log as well as a TTY. */
function limitsSummary(limits: {
	fiveHourPct: number | null
	sevenDayPct: number | null
	modelLimits: { model: string; window: string; pct: number | null }[]
}): string {
	const models = limits.modelLimits.map(m => ` · ${m.model}(${m.window}) ${bar(m.pct, 6)} ${pct(m.pct)}`).join('')
	// Ultra plans have no 5h window, so oauth/usage reports none.
	const five = limits.fiveHourPct === null ? '' : `5h ${bar(limits.fiveHourPct)} ${pct(limits.fiveHourPct)} · `
	return `${five}weekly ${bar(limits.sevenDayPct)} ${pct(limits.sevenDayPct)}${models}`
}

/** Every message the collector, notifier and self-update emit, as a stream
 *  line. The level picks the glyph so a problem never reads like a result. */
const stream: Log = (level, m) => {
	line(level === 'warn' ? yellow('!') : note, m)
}

/** Upload result as one stream line — the shape `run` and `watch` share.
 *  Dropped records are the only part worth a colour: they are lost data. */
function cycleLine(r: { sent: number; accepted: number; duplicates: number; dropped: number; files: number }): void {
	const dropped = r.dropped > 0 ? ` · ${yellow(`${r.dropped} dropped`)}` : ''
	line(
		r.dropped > 0 ? yellow('!') : green('↑'),
		`${r.sent} sent ${dim(`· ${r.accepted} accepted · ${r.duplicates} dup · ${r.files} file${r.files === 1 ? '' : 's'}`)}${dropped}`,
	)
}

async function cmdRun(): Promise<void> {
	const cfg = loadConfig()
	const r = await runOnce(cfg, stream)
	cycleLine(r)
	const limits = await reportLimitsOnce(cfg, stream)
	if (limits) {
		line(note, `${limitsSummary(limits)} ${dim(`· ${limits.source}`)}`)
	}
	if (r.failed) {
		process.exitCode = 1
	}
}

async function cmdLimits(): Promise<void> {
	const cfg = loadConfig()
	const limits = await reportLimitsOnce(cfg, stream)
	if (!limits) {
		process.exitCode = 1
		return
	}
	line(note, `${limitsSummary(limits)} ${dim(`· ${limits.source}`)}`)
}

async function cmdWatch(): Promise<void> {
	const cfg = loadConfig()
	const settings = readStore(cfg.storePath)
	const raw =
		flag('interval') == null
			? (positiveNumber(process.env.USAGEFLEET_INTERVAL, settings.interval) ?? 15)
			: Number(flag('interval'))
	const interval = Math.max(1, Number.isFinite(raw) && raw > 0 ? raw : 15) * 1000
	// Limits reporting is decoupled from the much faster usage poll. Default
	// interval depends on how the reading is fetched: subscription logins use the
	// free oauth/usage endpoint (60s keeps the dashboard split fresh at zero token
	// cost), API keys pay a 1-token Messages ping per reading (300s). An explicit
	// USAGEFLEET_LIMITS_INTERVAL or `limitsInterval` file key overrides both.
	const rawLimits = positiveNumber(process.env.USAGEFLEET_LIMITS_INTERVAL, settings.limitsInterval)
	const explicitLimits = rawLimits ? rawLimits * 1000 : null
	let limitsInterval = explicitLimits ?? 60_000
	let lastLimitsAt = 0
	// Self-update: once at startup, then every USAGEFLEET_UPDATE_INTERVAL seconds
	// (default 6h — a release lands on a device the same day, not the next).
	// USAGEFLEET_UPDATE=0 or `"update": false` opts out.
	const rawUpdate = positiveNumber(process.env.USAGEFLEET_UPDATE_INTERVAL, settings.updateInterval) ?? 6 * 60 * 60
	const updateInterval = Math.max(60, rawUpdate) * 1000
	let lastUpdateAt = 0
	const watching = [cfg.projectsDir, cfg.desktopDir, ...cfg.piDirs, cfg.jcodeDir, cfg.pjDir, cfg.agentDir].filter(
		(d): d is string => !!d,
	)
	console.log(header(`watching every ${interval / 1000}s`))
	console.log(hint(`${watching.map(tilde).join(' · ')} → ${host(endpoint())}`))
	console.log('')
	let stopping = false
	let timer: ReturnType<typeof setTimeout> | null = null
	let running = false
	const dirCache: DirCache = new Map()
	const tokenOwners = new Map<string, string>()
	const heartbeat = { nextAt: 0 }
	const tick = async () => {
		if (stopping) {
			return
		}
		running = true
		try {
			installGuards(cfg.only)
			const r = await runOnce(cfg, stream, dirCache, tokenOwners, heartbeat)
			// Dropped records are real data loss, so they must show up even in a
			// cycle that uploaded nothing.
			if (r.sent > 0 || r.dropped > 0) {
				cycleLine(r)
			}
			const nowMs = Date.now()
			if (nowMs - lastUpdateAt >= updateInterval) {
				lastUpdateAt = nowMs
				const updated = await checkForUpdate((level, m) => line(level === 'ok' ? blue('↻') : yellow('!'), m))
				// `login` restarts only the installed service. Any other watch (a container's command, a terminal)
				// exits so its supervisor starts the new version; non-zero because `restart: on-failure` ignores 0.
				if (updated && !isServiceProcess()) {
					line(blue('↻'), `exiting to restart on ${updated}`)
					process.exit(75)
				}
			}
			if (nowMs - lastLimitsAt >= limitsInterval) {
				lastLimitsAt = nowMs
				const limits = await reportLimitsOnce(cfg, stream)
				if (limits) {
					line(note, limitsSummary(limits))
				}
				if (explicitLimits === null) {
					limitsInterval = limits?.source === 'api' ? 300_000 : 60_000
				}
			}
		} catch (error) {
			line(yellow('!'), `cycle error ${dim((error as Error).message)}`)
		} finally {
			running = false
		}
		if (!stopping) {
			timer = setTimeout(tick, interval)
		}
	}
	function shutdown() {
		stopping = true
		if (timer) {
			clearTimeout(timer)
		}
		line(note, dim('stopping…'))
		// Let an in-flight cycle finish committing offsets; hard-exit fallback.
		const bail = setTimeout(() => process.exit(0), 5000)
		bail.unref()
		const wait = setInterval(() => {
			if (!running) {
				clearInterval(wait)
				process.exit(0)
			}
		}, 100)
		wait.unref()
	}
	process.on('SIGINT', shutdown)
	process.on('SIGTERM', shutdown)
	await tick()
}

function cmdNotifyTest(): void {
	const cfg = loadNotifyConfig()
	if (!cfg.enabled) {
		console.log(
			warn(
				'notify',
				'disabled · mode off, or USAGEFLEET_NOTIFY=0 / `"notifications": false` · see `usagefleet config`',
			),
		)
		return
	}
	sendNotification('usagefleet', 'Test notification — desktop alerts are working.', {
		urgency: 'normal',
	})
	console.log(
		step(
			'notified',
			`${detectOs()} · thresholds ${cfg.thresholds.join(', ')}%${cfg.notifyReset ? ' · on reset' : ''}`,
		),
	)
}

async function cmdStatus(): Promise<void> {
	const cfg = loadConfig()
	const { limits, state } = readStore(cfg.storePath)
	const tracked = Object.keys(state.files).length
	const mb = (Object.values(state.files).reduce((a, f) => a + f.offset, 0) / 1_048_576).toFixed(1)
	const svc = serviceStatus()
	console.log(header())
	console.log('')

	console.log(serviceLine(svc))
	if (cfg.only === 'agent') {
		console.log(stateLine('ok', 'scope', 'agent only'))
	} else {
		const creds = await detectClaudeCreds()
		console.log(
			creds
				? stateLine(
						'ok',
						'claude',
						`${creds.source}${dim(creds.subscriptionType ? ` · ${creds.subscriptionType}` : '')}`,
					)
				: stateLine('warn', 'claude', `no login ${dim('· sign in with `claude` or set ANTHROPIC_API_KEY')}`),
		)
		console.log(
			limits
				? stateLine(
						limitHealth(limits.fiveHourPct, limits.sevenDayPct),
						'limits',
						`${limitsSummary({ ...limits, modelLimits: [] })} ${dim(ago(limits.at))}`,
					)
				: stateLine('warn', 'limits', `no reading yet ${dim('· run `usagefleet limits`')}`),
		)
	}

	console.log('')
	console.log(row('endpoint', host(endpoint())))
	console.log(
		row(
			'device',
			`${state.deviceId} · token ${(cfg.only === 'agent' ? cfg.token : tokenFor(cfg, detectClaudeAccount()?.extId)).slice(0, 8)}…`,
		),
	)
	const watching = [cfg.projectsDir, cfg.desktopDir, ...cfg.piDirs, cfg.jcodeDir, cfg.pjDir, cfg.agentDir].filter(
		(d): d is string => !!d,
	)
	for (const [i, dir] of watching.entries()) {
		console.log(row(i === 0 ? 'watching' : '', tilde(dir)))
	}
	console.log(
		row('tracked', `${tracked} file${tracked === 1 ? '' : 's'} · ${mb} MB read · synced ${ago(state.updatedAt)}`),
	)
	console.log(row('config', tilde(cfg.storePath)))
}

function serviceLine(svc: ServiceStatus): string {
	if (svc.state === 'running') {
		return stateLine('ok', 'service', `running${svc.pid ? dim(` · pid ${svc.pid}`) : ''}`)
	}
	if (svc.state === 'no autostart') {
		return stateLine('warn', 'service', `no autostart here ${dim('· keep `usagefleet watch` running yourself')}`)
	}
	return stateLine(
		'bad',
		'service',
		`${svc.state} ${dim(svc.state === 'stopped' ? '· check the log' : '· run `usagefleet login`')}`,
	)
}

/** Worst of the two windows decides the dot colour. */
function limitHealth(fiveHour: number | null, sevenDay: number | null): 'ok' | 'warn' | 'bad' {
	const worst = Math.max(fiveHour ?? 0, sevenDay ?? 0)
	return worst >= 95 ? 'bad' : worst >= 80 ? 'warn' : 'ok'
}

/** Setup in one command: `usagefleet login <device-token>`, then install the
 *  background service, which refuses to install without a resolvable token.
 *  The write merges over the existing store, so re-running login rotates the
 *  token without resetting tail offsets. Omitting the token re-runs setup with
 *  whatever is already configured, which is what self-update does: the stored
 *  server stays too, so a self-hosted collector never drifts to the hosted one. */
async function cmdLogin(): Promise<void> {
	const only = flag('only')
	const selectors = process.argv.slice(3).filter(a => a === '--only' || a.startsWith('--only='))
	if (selectors.length > 1 || (selectors.length && only !== 'agent' && only !== 'all')) {
		console.error(fail('only', 'use --only agent or --only all'))
		return process.exit(1)
	}
	const rawEndpoint = flag('endpoint')
	if (process.argv.some(a => a === '--endpoint' || a.startsWith('--endpoint='))) {
		// Rejected loudly rather than ignored: falling back to the stored or hosted
		// server would ship this device's usage somewhere the user did not name.
		const origin = rawEndpoint ? parseEndpoint(rawEndpoint) : null
		if (!origin) {
			console.error(fail('endpoint', 'expected a URL · e.g. --endpoint https://usage.example.com'))
			return process.exit(1)
		}
		updateStore(storePath(), store => {
			store.endpoint = origin === DEFAULT_ENDPOINT ? undefined : origin
		})
		if (origin.startsWith('http:')) {
			console.log(warn('endpoint', 'plain http · the device token travels unencrypted'))
		}
	}

	// Positional, with the retired `--token` flag still accepted: it is printed by
	// every collector older than the rename and pasted into provisioning scripts.
	// Apply it to the env loadConfig() reads rather than writing it to the store,
	// so there is exactly one precedence chain and install() persists its single
	// winner. Writing to the store first inverted the precedence: loadConfig
	// prefers the env, so a stale USAGEFLEET_TOKEN in the login shell beat the
	// argument and got written back over it, silently voiding token rotation. It
	// also means a rejected value never reaches disk.
	const token =
		process.argv
			.slice(3)
			.find((a, i, args) => !a.startsWith('-') && args[i - 1] !== '--endpoint' && args[i - 1] !== '--only') ??
		flag('token')
	if (only && (token || process.env.USAGEFLEET_TOKEN || readStore().token)) {
		updateStore(storePath(), store => {
			store.only = only === 'agent' ? 'agent' : undefined
		})
	}
	const agentOnly = readStore().only === 'agent'
	if (token) {
		process.env.USAGEFLEET_TOKEN = token
		// Before install(), so the service it starts already routes this account here.
		// Logging in once per Claude account is how a machine that switches between
		// accounts in different fleets keeps each one's usage in its own fleet.
		const account = agentOnly ? null : detectClaudeAccount()
		if (account) {
			updateStore(storePath(), store => {
				store.accountTokens = { ...store.accountTokens, [account.extId]: token }
			})
			console.log(step('claude account', `${account.email ?? account.extId} reports with this token`))
		}
	}
	const { install, removeOtherGuards } = await import('./service.js')
	install()
	// The previous service could still restore its hooks until install restarted it.
	if (agentOnly) {
		removeOtherGuards()
		console.log(step('scope', 'agent only'))
	}

	// After the service, so a completion problem can never fail the part that
	// matters. Self-update re-runs `login`, which keeps completions in step with
	// new commands without the user doing anything.
	try {
		for (const { shell, path, rc } of installCompletions()) {
			console.log(step(`${shell} completions`, tilde(path)))
			if (rc) {
				console.log(row('shell', `${tilde(rc)} updated · restart the shell to pick it up`))
			}
		}
	} catch (error) {
		console.log(warn('completions', (error as Error).message))
	}
}

/** Padded two-column list — name in white, meaning in gray, like the result
 *  lines. Shared by `help` and `config`. */
function print(rows: [string, string][]): void {
	const width = Math.max(...rows.map(([name]) => name.length))
	for (const [name, meaning] of rows) {
		console.log(`  ${name.padEnd(width)}  ${dim(meaning)}`)
	}
}

/** Where settings live: every knob is a key in the config file, and the
 *  matching env var overrides it. Reads nothing: it must work before a token
 *  exists, when the config is what you're fixing. */
function cmdConfig(): void {
	const knobs: [string, string, string][] = [
		['token', 'USAGEFLEET_TOKEN', 'device token from the Devices page'],
		['only', '—', 'login --only agent or --only all'],
		['endpoint', '—', 'self-hosted server · set only by `login --endpoint <url>`'],
		['projectsDir', 'USAGEFLEET_PROJECTS', 'override ~/.claude/projects'],
		['desktopDir', 'USAGEFLEET_DESKTOP', 'override the Claude Desktop dir ("off" disables)'],
		['piDir', 'USAGEFLEET_PI', 'pi session dirs · string or array; env comma-separated'],
		['jcodeDir', 'USAGEFLEET_JCODE', 'override ~/.jcode/sessions ("off" disables)'],
		['pjDir', 'USAGEFLEET_PJ', 'override ~/.pj/sessions ("off" disables)'],
		['agentDir', 'USAGEFLEET_AGENT', 'override ~/.agents/sessions ("off" disables)'],
		['interval', 'USAGEFLEET_INTERVAL', 'watch interval seconds (default 15)'],
		[
			'limitsInterval',
			'USAGEFLEET_LIMITS_INTERVAL',
			'seconds between limits reports (default 60; 300 on API keys)',
		],
		['batch', 'USAGEFLEET_BATCH', 'records per upload (default 100, max 1000)'],
		['notifications', 'USAGEFLEET_NOTIFY', 'desktop notifications (false/0 disables)'],
		['notifyMode', 'USAGEFLEET_NOTIFY_MODE', 'alert preset: off | quiet | standard | steady | critical'],
		['notifyReset', 'USAGEFLEET_NOTIFY_RESET', 'also alert when a window that crossed a threshold resets'],
		['notifyThresholds', 'USAGEFLEET_NOTIFY_THRESHOLDS', '% alerts · array; env comma list (replaces the preset)'],
		['update', 'USAGEFLEET_UPDATE', 'self-update while watching (false/0 disables)'],
		['updateInterval', 'USAGEFLEET_UPDATE_INTERVAL', 'seconds between update checks (default 21600)'],
		['—', 'USAGEFLEET_CONFIG', 'relocate the config file (env only — it locates the file)'],
	]
	console.log(header())
	console.log(hint('settings, tail offsets and notification marks'))
	console.log('')
	console.log(row('file', tilde(storePath())))
	console.log('')
	console.log(hint('file key · env override wins'))
	const keyWidth = Math.max(...knobs.map(([key]) => key.length))
	const envWidth = Math.max(...knobs.map(([, env]) => env.length))
	for (const [key, env, meaning] of knobs) {
		console.log(`  ${key.padEnd(keyWidth)}  ${env.padEnd(envWidth)}  ${dim(meaning)}`)
	}
	console.log('')
	console.log(hint('`usagefleet status` shows the resolved values'))
}

/** Print a completion script, or the shells we know how to write one for. */
function cmdCompletion(): void {
	const shell = process.argv[3]
	if (!shells.includes(shell as Shell)) {
		console.error(fail('completion', `expected one of ${shells.join(', ')}`))
		process.exitCode = 1
		return
	}
	console.log(completionScript(shell as Shell))
}

/** Command list, in the same padded-column style as the result lines. */
function help(): void {
	console.log(header())
	console.log('')
	print(commands.map(c => [c.args ? `${c.name} ${c.args}` : c.name, c.meaning]))
	console.log('')
	console.log(hint('`usagefleet config` lists the config file and its env overrides'))
}

async function main(): Promise<void> {
	// Log-and-continue for the long-running watch daemon: a stray rejection must
	// not silently kill the background service. One-shot commands still set a
	// non-zero exit via their own error paths.
	//
	// stderr, not `line()`: `usagefleet guard` runs as a UserPromptSubmit hook and
	// Claude Code injects a hook's stdout into the model's context, so a crash
	// notice on stdout would end up in the conversation.
	process.on('unhandledRejection', reason => {
		console.error(`${yellow('!')} unhandled rejection ${dim(String(reason))}`)
	})
	process.on('uncaughtException', err => {
		console.error(`${yellow('!')} uncaught exception ${dim((err as Error).message)}`)
	})

	const cmd = process.argv[2] ?? 'help'
	switch (cmd) {
		case 'run': {
			return cmdRun()
		}
		case 'watch': {
			return cmdWatch()
		}
		case 'limits': {
			return cmdLimits()
		}
		case 'guard': {
			// The hook bakes the store path as `--config` (hook.ts guardHook): exec form has no env.
			const config = flag('config')
			if (config) {
				process.env.USAGEFLEET_CONFIG = config
			}
			const harness = flag('harness')
			process.exitCode = await runGuard(
				harness === 'pi' || harness === 'jcode' || harness === 'pj' ? harness : 'claude',
			)
			return
		}
		case 'update': {
			console.log(header())
			console.log('')
			await checkForUpdate(
				(level, m) => console.log(level === 'ok' ? step('update', m) : warn('update', m)),
				true,
			)
			return
		}
		case 'notify-test': {
			return cmdNotifyTest()
		}
		case 'status': {
			return cmdStatus()
		}
		case 'config': {
			return cmdConfig()
		}
		case 'completion': {
			return cmdCompletion()
		}
		// Flags only: bare `usagefleet` already prints the version in its header.
		case '--version':
		case '-v': {
			console.log(RELEASE_VERSION)
			return
		}
		// `install` (and `init` before it) named this step until it became `login`.
		// Both still dispatch: they are pasted into scripts and printed by every
		// collector old enough to predate the rename.
		case 'login':
		case 'init':
		case 'install': {
			return cmdLogin()
		}
		case 'uninstall': {
			const { uninstall } = await import('./service.js')
			uninstall()
			removeCompletions()
			return
		}
		case 'help':
		case '--help':
		case '-h': {
			return help()
		}
		// Anything else is a mistake, not a request for help: say so, guess what was
		// meant, and exit non-zero so a script notices the typo instead of reading a
		// help screen as success.
		default: {
			const near = suggest(cmd)
			console.error(fail('unknown', `${cmd}${near ? ` · did you mean \`${near}\`?` : ''}`))
			console.error(hint('`usagefleet help` lists every command'))
			process.exitCode = 1
		}
	}
}

main().catch(error => {
	console.error(fail('error', (error as Error).message))
	process.exit(1)
})
