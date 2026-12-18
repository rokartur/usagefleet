import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { installAgentPlugin, uninstallAgentPlugin } from './agent-plugin.js'
import { endpoint, loadConfig } from './config.js'
import { installPromptHook, uninstallPromptHook } from './hook.js'
import { installJcodeGuards, uninstallJcodeGuards } from './jcode-hook.js'
import { windowsSystemTool } from './os.js'
import { installPiGuard, uninstallPiGuard } from './pi-hook.js'
import { readStore, storePath, updateStore } from './store.js'
import type { Config } from './types.js'
import { fail, header, hint, host, row, step, tilde, warn } from './ui.js'

const LABEL = 'dev.usagefleet.collector'
/** Scheduled Task name on Windows (mirrors the launchd label / systemd unit). */
const TASK = 'usagefleet'

/** Extra env the service needs that does not carry the USAGEFLEET_ prefix.
 *  CLAUDE_CONFIG_DIR picks which Claude login this collector watches, so a
 *  service that lost it would silently report the default account instead. */
const EXTRA_PASSTHROUGH_ENV = new Set(['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR'])

/** Per-user dir for the collector's own runtime files: the Windows launcher and
 *  its log, the macOS notifier app, plus the binary copy that pre-npm releases left there. */
function stableBinDir(): string {
	if (process.platform === 'darwin') {
		return join(homedir(), 'Library', 'Application Support', 'usagefleet')
	}
	if (process.platform === 'win32') {
		return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'usagefleet')
	}
	return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'usagefleet')
}

/** Where the Windows launcher sends the collector's stdout/stderr (systemd has
 *  the journal — a hidden task has nowhere else to go). */
function windowsLogPath(): string {
	return join(stableBinDir(), 'usagefleet.log')
}

/** launchd log dir. Not /tmp: that is world-writable, so any other local account
 *  could pre-create the log path as a symlink and have the agent write through
 *  it as this user. ~/Library/Logs is the platform's answer and is user-owned. */
function macLogDir(): string {
	return join(homedir(), 'Library', 'Logs', 'usagefleet')
}

function windowsVbsPath(): string {
	return join(stableBinDir(), 'usagefleet-watch.vbs')
}

/** One fixed path for the macOS notifier, whatever Node install runs the CLI. */
export function notifierAppPath(): string {
	return join(stableBinDir(), 'UsageFleet.app')
}

/** Where releases before the npm switch parked their copy of the binary. Only
 *  cleanup touches it now. */
function stableBinPath(): string {
	return join(stableBinDir(), process.platform === 'win32' ? 'usagefleet.exe' : 'usagefleet')
}

/** True when running as a compiled single-file executable rather than
 *  `node dist/index.js`. A bun `--compile` binary has no real re-invokable
 *  script at argv[1]: it's absent, equals the exec path, or points into bun's
 *  virtual bundle filesystem (`/$bunfs/…` on POSIX, `…~BUN\…` on Windows).
 *  Treating that virtual path as a real script (the old bug) baked a bogus
 *  argument into the service command, so the launched process saw an unknown
 *  command, printed help, and exited cleanly — leaving the service down. */
export function looksLikeCompiledBinary(scriptPath: string | undefined, execPath: string): boolean {
	if (!scriptPath || scriptPath === execPath) {
		return true
	}
	if (scriptPath.includes('/$bunfs/')) {
		return true
	}
	if (/[\\/]~BUN[\\/]/.test(scriptPath)) {
		return true
	}
	return false
}

function real(p: string): string {
	try {
		return realpathSync(p)
	} catch {
		return p
	}
}

/** The `usagefleet` a shell would run, when that is NOT this install — e.g. the
 *  standalone binary a pre-npm release left in /usr/local/bin, which sits ahead
 *  of the npm prefix on most PATHs and would keep answering after an upgrade.
 *  Only the first hit matters: that is the one the shell picks. */
export function shadowingBinary(pathEnv: string | undefined, self: string): string | null {
	const name = process.platform === 'win32' ? 'usagefleet.exe' : 'usagefleet'
	for (const dir of (pathEnv || '').split(delimiter).filter(Boolean)) {
		const candidate = join(dir, name)
		if (existsSync(candidate)) {
			return real(candidate) === real(self) ? null : candidate
		}
	}
	return null
}

/** The node path to bake into the service definition. `execPath` is the real
 *  binary, and under Homebrew that is a versioned keg
 *  (`/opt/homebrew/Cellar/node/26.7.0/bin/node`) which the next `brew upgrade`
 *  deletes. The running collector survives on its open file, but the moment it
 *  stops launchd can no longer spawn it (EX_CONFIG, penalty box) and the
 *  machine silently drops off the fleet until the next `login` — every prompt
 *  it sends from then on goes untracked. Brew keeps
 *  `<prefix>/opt/<formula>` pointing at the formula's current keg, so that name
 *  is what survives. Not verified against `execPath`: after an upgrade the two
 *  differ by design, and the version brew now links is the one to run. Other
 *  managers (nvm, fnm, asdf) keep old versions installed, so their versioned
 *  paths are left alone. */
export function stableNodePath(execPath: string): string {
	const keg = /^(.*)\/Cellar\/(node(?:@[^/]+)?)\/[^/]+\/bin\/node$/.exec(execPath)
	if (!keg) {
		return execPath
	}
	const stable = join(keg[1], 'opt', keg[2], 'bin', 'node')
	return existsSync(stable) ? stable : execPath
}

/** Program + leading args to launch `watch`. npm installs a script, so this is
 *  normally an absolute node plus the global package path — both survive PATH
 *  being nearly empty, which is what launchd and systemd hand the service. */
function programArgs(): string[] {
	const script = process.argv[1]
	if (looksLikeCompiledBinary(script, process.execPath)) {
		// Only a locally built `bun --compile` binary reaches this now: it has no
		// re-invokable script, so the service launches the executable itself.
		return [process.execPath, 'watch']
	}
	// V8's default young generation kept the idle daemon at ~66 MB footprint; 1 MB semi-spaces
	// hold it at ~34 MB for the same CPU. Only works as a launch flag, and bun ignores it.
	return [stableNodePath(process.execPath), '--max-semi-space-size=1', script as string, 'watch']
}

/** Write the Claude Code hook, the pi extension, the jcode and pj gates and the
 *  agent CLI plugin, or restore whichever went missing: `login` calls it once and
 *  every `watch` tick again, so a removed guard is back within one interval. Same
 *  binary, different entry point: the service watches, the hooks run the
 *  unadvertised `guard` command. */
export function installGuards(only?: Config['only']): void {
	if (only === 'agent') {
		installAgentPlugin()
		return
	}
	const guardProg = [...programArgs().slice(0, -1), 'guard']
	installPromptHook(guardProg)
	installPiGuard([...guardProg, '--harness', 'pi'])
	installJcodeGuards(guardProg)
	installAgentPlugin()
}

function macPlistPath(): string {
	return join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
}

function systemdUnitPath(): string {
	return join(homedir(), '.config', 'systemd', 'user', 'usagefleet.service')
}

/** sd_booted(3): without systemd as init (a Docker container, WSL without it) a unit would never start. */
function systemdBooted(): boolean {
	return existsSync('/run/systemd/system')
}

/** Env vars that are actually set, for baking into the unit so the service
 *  behaves like the install shell. Derived from the USAGEFLEET_ prefix rather
 *  than a hand-kept allowlist: that list had already drifted, silently dropping
 *  USAGEFLEET_PI, USAGEFLEET_DESKTOP and USAGEFLEET_LIMITS_INTERVAL, so a
 *  documented override did nothing once the collector ran as a service. */
export function presentEnv(source = process.env): [string, string][] {
	// Autostart has its own environment. Carry the scheduling hint across restarts
	// without writing a GitHub credential into a service definition.
	const env = { ...source }
	if (env.GITHUB_TOKEN?.trim()) {
		env.USAGEFLEET_FAST_UPDATES = '1'
	}
	return Object.entries(env).filter(
		(entry): entry is [string, string] =>
			!!entry[1] && (entry[0].startsWith('USAGEFLEET_') || EXTRA_PASSTHROUGH_ENV.has(entry[0])),
	)
}

/**
 * What the unit carries from the install shell. The store names the server (`login --endpoint`),
 * and the unit must never hold a token that can outlive it:
 *
 * - The service starts without the shell's `XDG_CONFIG_HOME`, so a store that is not at the path
 *   a bare process resolves is pinned with `USAGEFLEET_CONFIG`. Unpinned, the service finds no
 *   store there, falls back to the hosted server and reports the baked token and this machine's
 *   usage to it.
 * - A token another server issued (and an agent-only one) is left out of the unit: with the
 *   store gone the service then has no token and stops, where a baked one would report to the
 *   hosted server. A hosted token stays, so a lost store only costs the tail offsets.
 */
export function serviceEnv(
	present: [string, string][],
	cfg: Pick<Config, 'only' | 'storePath'>,
	selfHosted: boolean,
	homeStore = join(homedir(), '.config', 'usagefleet', 'config.json'),
): [string, string][] {
	const agent = cfg.only === 'agent'
	const env = present.filter(([key]) => {
		if (key === 'USAGEFLEET_CONFIG') {
			return false
		}
		if (key === 'USAGEFLEET_TOKEN') {
			return !agent && !selfHosted
		}
		return !agent || !EXTRA_PASSTHROUGH_ENV.has(key)
	})
	const store = resolve(cfg.storePath)
	if (agent || selfHosted || store !== homeStore) {
		env.push(['USAGEFLEET_CONFIG', store])
	}
	return env
}

/** Escape a string for a VBScript double-quoted literal (only `"` is special). */
function vbs(s: string): string {
	return `"${s.replaceAll('"', '""')}"`
}

/** Hidden launcher for the Scheduled Task. A bun-compiled collector is a console
 *  app, so running it straight from Task Scheduler pops a console window that
 *  stays up for the whole session; wscript.exe is windowless and starts the
 *  collector with window style 0. It also carries the USAGEFLEET_* env the way
 *  the plist/unit does (Task XML has no env support) and redirects output to a
 *  log file, since a hidden process has no console to print to.
 *  The loop restarts a collector that exits non-zero, 30s apart like systemd's
 *  RestartSec: Task Scheduler sees only wscript's exit code, never the collector's. */
export function windowsLauncherVbs(prog: string[], env: [string, string][], logPath: string): string {
	const quoted = prog.map(p => `"${p}"`).join(' ')
	// `cmd /c ""prog" args > "log""` is cmd's canonical form for quoted paths.
	const cmdLine = `"${windowsSystemTool('cmd')}" /d /c "${quoted} > "${logPath}" 2>&1"`
	const envLines = env
		// A newline would end the VBS statement; such a value can't be represented.
		.filter(([, v]) => !/[\r\n]/.test(v))
		.map(([k, v]) => `env(${vbs(k)}) = ${vbs(v)}`)
	return [
		"' usagefleet background launcher — generated by `usagefleet login`.",
		'Set sh = CreateObject("WScript.Shell")',
		'Set env = sh.Environment("Process")',
		...envLines,
		'Do',
		`	If sh.Run(${vbs(cmdLine)}, 0, True) = 0 Then Exit Do`,
		'	WScript.Sleep 30000',
		'Loop',
		'',
	].join('\r\n')
}

/** Scheduled Task definition: run at logon, restart on failure, no time limit —
 *  the Windows equivalent of RunAtLoad+KeepAlive / Restart=always.
 *  <Settings> children follow the order Windows itself exports; the schema is a
 *  strict sequence and rejects the whole file if they're shuffled. */
export function windowsTaskXml(vbsPath: string, userId: string): string {
	return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>UsageFleet collector</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xml(userId)}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xml(userId)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(windowsSystemTool('wscript'))}</Command>
      <Arguments>//B //Nologo "${xml(vbsPath)}"</Arguments>
    </Exec>
  </Actions>
</Task>
`
}

/** Current user as DOMAIN\user (or just user), for the task's principal. */
function windowsUserId(): string {
	const user = process.env.USERNAME || process.env.USER || ''
	const domain = process.env.USERDOMAIN
	return domain ? `${domain}\\${user}` : user
}

function schtasks(...args: string[]): boolean {
	try {
		execFileSync(windowsSystemTool('schtasks'), args, { stdio: 'ignore' })
		return true
	} catch {
		return false
	}
}

function xml(s: string): string {
	return s
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&apos;')
}

export function install(): void {
	// Pre-flight: refuse to install a service whose baked `watch` would throw on
	// every launch, because the service manager crash-loops it invisibly (only the
	// log file shows it). Resolving through loadConfig() is what makes this a real
	// pre-flight rather than a lookalike: it is the same call `watch` makes, so a
	// missing token fails here or not at all.
	let cfg: Config
	try {
		cfg = loadConfig()
	} catch (error) {
		console.error(fail('config', (error as Error).message))
		console.error(hint('  usagefleet login --token-stdin'))
		return process.exit(1)
	}

	// A token that only ever lived in this shell's env is lost to every later
	// invocation: `usagefleet guard` runs from Claude Code's environment, which
	// carries no USAGEFLEET_* vars (hook.ts bakes the command, not the env), so the
	// token would be missing outright and the guard would fail open. Pin it to disk.
	const stored = readStore()
	if (stored.token !== cfg.token) {
		// Only on a real change: `update` re-runs install every six hours, and this
		// file is shared with the running collector's offset writes.
		updateStore(storePath(), store => {
			store.token = cfg.token
		})
	}

	console.log(header())
	console.log('')
	console.log(step('configured', host(endpoint())))

	// Windows: stop a running task first, or `schtasks /run` below is ignored (the
	// task is IgnoreNew) — leaving the OLD version resident after an "update".
	if (process.platform === 'win32') {
		schtasks('/end', '/tn', TASK)
	}

	// Upgrading from a pre-npm release leaves its binary copy behind, and nothing
	// points at it once the definition below is rewritten.
	removeStableBin()
	const prog = programArgs()
	const shadow = shadowingBinary(process.env.PATH, process.argv[1] ?? process.execPath)
	if (shadow) {
		console.log(warn('path', `another usagefleet runs first · rm ${tilde(shadow)}`))
	}
	// Keep the device token, its server and its scope together (serviceEnv). A missing store must
	// never leave a service with a working token and the default (all) scope or the hosted server.
	const env = serviceEnv(presentEnv(), cfg, stored.endpoint !== undefined)
	installGuards(cfg.only)

	if (process.platform === 'darwin') {
		const envXml = env.map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join('\n')
		const progXml = prog.map(p => `    <string>${xml(p)}</string>`).join('\n')
		const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${progXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardErrorPath</key><string>${xml(join(macLogDir(), 'usagefleet.err.log'))}</string>
  <key>StandardOutPath</key><string>${xml(join(macLogDir(), 'usagefleet.out.log'))}</string>
</dict>
</plist>
`
		const path = macPlistPath()
		mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true })
		mkdirSync(macLogDir(), { recursive: true })
		// 0600: this file carries USAGEFLEET_TOKEN and ANTHROPIC_API_KEY, the same
		// secrets the config file deliberately holds at 0600.
		writeFileSync(path, plist, { encoding: 'utf-8', mode: 0o600 })
		chmodSync(path, 0o600) // writeFileSync's mode does not apply to an existing file
		const domain = `gui/${process.getuid?.()}`
		// execFile (no shell) so `path` is never subject to shell interpolation.
		// Reload-safe: boot out any previous instance first so re-running install
		// (e.g. to apply an update) swaps in the new binary instead of leaving the
		// old one resident.
		try {
			execFileSync('launchctl', ['bootout', domain, path], { stdio: 'ignore' })
		} catch {
			/* not loaded yet — fine */
		}
		let loaded = false
		try {
			execFileSync('launchctl', ['bootstrap', domain, path], {
				stdio: 'inherit',
			})
			loaded = true
		} catch {
			try {
				execFileSync('launchctl', ['load', path], { stdio: 'inherit' })
				loaded = true
			} catch {
				/* report below; user can load manually */
			}
		}
		// Only when the (re)load failed — i.e. the old job is still resident, so this
		// is the one thing that can swap it. On a job launchd just started via
		// RunAtLoad, `kickstart -k` kills that instance and the respawn waits out
		// ThrottleInterval: a guaranteed 30s hole where `status` right after an
		// update reads "stopped".
		if (!loaded) {
			try {
				execFileSync('launchctl', ['kickstart', '-k', `${domain}/${LABEL}`], {
					stdio: 'ignore',
				})
			} catch {
				/* best-effort */
			}
		}
		console.log(step('service', 'launchd · starts at login'))
		console.log(row('logs', tilde(macLogDir())))
		return collectingNow()
	}

	if (process.platform === 'linux' && systemdBooted()) {
		// systemd: quote values, escape backslash/quote, reject newlines.
		const envLines = env
			.filter(([, v]) => !/[\r\n]/.test(v))
			.map(([k, v]) => `Environment="${k}=${v.replaceAll(/[\\"]/g, m => `\\${m}`)}"`)
			.join('\n')
		const unit = `[Unit]
Description=UsageFleet collector
Wants=network-online.target
After=network-online.target
# Cap respawns so a misconfigured unit can't loop forever.
StartLimitIntervalSec=120
StartLimitBurst=5

[Service]
ExecStart=${prog.join(' ')}
Restart=always
RestartSec=30
${envLines}

[Install]
WantedBy=default.target
`
		const path = systemdUnitPath()
		mkdirSync(join(homedir(), '.config', 'systemd', 'user'), {
			recursive: true,
		})
		// 0600: the unit bakes USAGEFLEET_TOKEN and ANTHROPIC_API_KEY into Environment=.
		writeFileSync(path, unit, { encoding: 'utf-8', mode: 0o600 })
		chmodSync(path, 0o600) // writeFileSync's mode does not apply to an existing file
		// Enable + start automatically so autostart "just works". `restart` after
		// enable picks up a new binary when re-running install to apply an update
		// (enable --now leaves an already-running unit untouched).
		const sc = (...args: string[]): boolean => {
			try {
				execFileSync('systemctl', ['--user', ...args], { stdio: 'inherit' })
				return true
			} catch {
				return false
			}
		}
		const reloaded = sc('daemon-reload')
		// Clear any prior failure / start-limit lockout so a re-install (e.g. to
		// recover a unit that crash-looped on an older buggy binary) isn't rejected
		// with "start request repeated too quickly". No-op on a healthy unit.
		sc('reset-failed', 'usagefleet')
		const enabled = sc('enable', '--now', 'usagefleet')
		if (reloaded && enabled) {
			sc('restart', 'usagefleet')
			// Keep the user manager (and thus the service) alive after logout.
			const user = process.env.USER || process.env.LOGNAME
			if (user) {
				try {
					execFileSync('loginctl', ['enable-linger', user], {
						stdio: 'ignore',
					})
				} catch {
					/* not critical; service still runs while logged in */
				}
			}
			console.log(step('service', 'systemd · starts at login'))
			return collectingNow()
		}
		console.log(warn('service', 'systemctl not driveable · enable it manually'))
		console.log(hint('  systemctl --user daemon-reload'))
		console.log(hint('  systemctl --user enable --now usagefleet'))
		console.log(hint('  loginctl enable-linger $USER    keep running after logout'))
		return
	}

	if (process.platform === 'win32') {
		const vbsPath = windowsVbsPath()
		mkdirSync(stableBinDir(), { recursive: true })
		// 0600: the launcher script embeds the same secrets as the plist/unit.
		// UTF-16 with BOM: wscript reads anything else as the ANSI code page, so a
		// profile like C:\Users\Łukasz would launch a path that does not exist.
		writeFileSync(vbsPath, `\uFEFF${windowsLauncherVbs(prog, env, windowsLogPath())}`, {
			encoding: 'utf16le',
			mode: 0o600,
		})

		// schtasks reads task XML as UTF-16 (a UTF-8 file is rejected as malformed).
		const xmlPath = join(tmpdir(), `usagefleet-task-${process.pid}.xml`)
		writeFileSync(xmlPath, `\uFEFF${windowsTaskXml(vbsPath, windowsUserId())}`, 'utf16le')
		// /f replaces any previous definition, so install doubles as the updater.
		const created =
			schtasks('/create', '/tn', TASK, '/xml', xmlPath, '/f') ||
			// Fallback for hosts that reject the XML (locale/schema quirks): a plain
			// onlogon task. Same launcher, minus restart-on-failure.
			schtasks(
				'/create',
				'/tn',
				TASK,
				'/sc',
				'onlogon',
				'/f',
				'/tr',
				`"${windowsSystemTool('wscript')}" //B //Nologo "${vbsPath}"`,
			)
		rmSync(xmlPath, { force: true })

		if (!created) {
			console.error(fail('service', 'scheduled task rejected · register it manually'))
			console.error(
				hint(
					`  schtasks /create /tn ${TASK} /sc onlogon /tr "\\"${windowsSystemTool('wscript')}\\" //B //Nologo \\"${vbsPath}\\""`,
				),
			)
			process.exit(1)
		}
		// Start now so install/update takes effect immediately, not at next logon.
		schtasks('/run', '/tn', TASK)
		console.log(step('service', 'scheduled task · starts at logon'))
		console.log(row('logs', tilde(windowsLogPath())))
		return collectingNow()
	}

	console.log(warn('service', `no autostart on ${process.platform} · run it yourself`))
	console.log(hint(`  ${prog.join(' ')}`))
}

/** Closing lines of a successful install: what is happening, and the two
 *  commands worth knowing next. */
function collectingNow(): void {
	console.log('')
	console.log(hint('collecting now.'))
	console.log(hint('  usagefleet status    current state'))
	console.log(hint('  usagefleet watch     foreground, live log'))
}

export interface ServiceStatus {
	state: 'running' | 'stopped' | 'not installed' | 'no autostart'
	pid?: number
}

/** Is the background service actually up? This is the one question `status`
 *  has to answer, so every probe is best-effort: an unreadable or unparseable
 *  service manager reads as stopped rather than throwing. */
export function serviceStatus(): ServiceStatus {
	// Capture stdout, silence stderr: a missing service is an expected answer here,
	// not something to spill onto the user's terminal.
	const query = (cmd: string, args: string[]): string | null => {
		try {
			// windowsHide: the service has no console, so a console child would open its own window.
			return execFileSync(cmd, args, {
				encoding: 'utf-8',
				stdio: ['ignore', 'pipe', 'ignore'],
				windowsHide: true,
			})
		} catch {
			return null
		}
	}

	if (process.platform === 'darwin') {
		if (!existsSync(macPlistPath())) {
			return { state: 'not installed' }
		}
		const out = query('launchctl', ['print', `gui/${process.getuid?.()}/${LABEL}`])
		const pid = out?.match(/\bpid = (\d+)/)?.[1]
		return pid ? { pid: Number(pid), state: 'running' } : { state: 'stopped' }
	}

	if (process.platform === 'linux' && systemdBooted()) {
		if (!existsSync(systemdUnitPath())) {
			return { state: 'not installed' }
		}
		const out = query('systemctl', ['--user', 'show', 'usagefleet', '--property=ActiveState,MainPID'])
		if (!out?.includes('ActiveState=active')) {
			return { state: 'stopped' }
		}
		const pid = Number(out.match(/MainPID=(\d+)/)?.[1] ?? 0)
		return pid > 0 ? { pid, state: 'running' } : { state: 'running' }
	}

	if (process.platform === 'win32') {
		// schtasks prints its labels and states in the UI language; the State enum name does not change.
		const out = query(windowsSystemTool('powershell'), [
			'-NoProfile',
			'-NonInteractive',
			'-Command',
			`(Get-ScheduledTask -TaskName ${TASK} -ErrorAction Stop).State`,
		])
		if (!out) {
			return { state: 'not installed' }
		}
		return { state: out.trim() === 'Running' ? 'running' : 'stopped' }
	}

	return { state: 'no autostart' }
}

/** Whether this process is the one the installed service runs, i.e. the one `login` restarts.
 *  Windows reports no pid, so a running task counts as this process, as it did before. */
export function isServiceProcess(): boolean {
	const svc = serviceStatus()
	return svc.state === 'running' && (svc.pid === undefined || svc.pid === process.pid)
}

/** Best-effort removal of the ~60 MB binary copy that pre-npm releases parked in
 *  the app-support dir (plus the `.old` file a Windows in-place update left).
 *  Runs on install too, so upgrading off the old channel reclaims the space. */
function removeStableBin(): void {
	for (const p of [stableBinPath(), `${stableBinPath()}.old`]) {
		try {
			rmSync(p, { force: true })
		} catch {
			/* ignore */
		}
	}
}

export function removeOtherGuards(): void {
	uninstallPromptHook()
	uninstallPiGuard()
	uninstallJcodeGuards()
}

export function uninstall(): void {
	removeOtherGuards()
	uninstallAgentPlugin()
	if (process.platform === 'darwin') {
		const path = macPlistPath()
		try {
			execFileSync('launchctl', ['bootout', `gui/${process.getuid?.()}`, path], {
				stdio: 'inherit',
			})
		} catch {
			try {
				execFileSync('launchctl', ['unload', path], { stdio: 'inherit' })
			} catch {
				/* ignore */
			}
		}
		removeStableBin()
		rmSync(notifierAppPath(), { force: true, recursive: true })
		// The plist too: launchd loads every agent in the folder at the next login (RunAtLoad), so a
		// plist left behind restarts the collector, and it holds the device token.
		rmSync(path, { force: true })
		console.log(step('removed', 'launchd agent · notification app'))
		return
	}
	if (process.platform === 'linux') {
		try {
			execFileSync('systemctl', ['--user', 'disable', '--now', 'usagefleet'], {
				stdio: 'inherit',
			})
		} catch {
			/* ignore */
		}
		removeStableBin()
		// The unit file holds the device token (and ANTHROPIC_API_KEY when it was set).
		rmSync(systemdUnitPath(), { force: true })
		console.log(step('removed', 'systemd unit'))
		return
	}
	if (process.platform === 'win32') {
		schtasks('/end', '/tn', TASK)
		const deleted = schtasks('/delete', '/tn', TASK, '/f')
		try {
			rmSync(windowsVbsPath(), { force: true })
		} catch {
			/* ignore */
		}
		removeStableBin()
		console.log(deleted ? step('removed', `scheduled task ${TASK}`) : row('service', `no task ${TASK} found`))
		return
	}
	console.log(row('service', `nothing to uninstall on ${process.platform}`))
}
