import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { windowsSystemTool } from './os.js'
import {
	looksLikeCompiledBinary,
	presentEnv,
	serviceEnv,
	shadowingBinary,
	stableNodePath,
	windowsLauncherVbs,
	windowsTaskXml,
} from './service.js'

describe(shadowingBinary, () => {
	// npm's global bin is a symlink into the package, so the install being checked
	// and the file on PATH are one executable under two names.
	it('accepts the npm bin symlink pointing at this install', () => {
		const root = mkdtempSync(join(tmpdir(), 'uf-path-'))
		const bin = join(root, 'bin')
		const pkg = join(root, 'lib', 'dist')
		mkdirSync(bin, { recursive: true })
		mkdirSync(pkg, { recursive: true })
		const self = join(pkg, 'index.js')
		writeFileSync(self, '#!/usr/bin/env node')
		symlinkSync(self, join(bin, 'usagefleet'))

		expect(shadowingBinary(bin, self)).toBeNull()
	})

	// The pre-npm installer dropped a standalone binary in /usr/local/bin, which
	// most PATHs put ahead of the npm prefix.
	it('reports an older binary that PATH reaches first', () => {
		const root = mkdtempSync(join(tmpdir(), 'uf-path-'))
		const old = join(root, 'usr-local-bin')
		const npm = join(root, 'npm-bin')
		mkdirSync(old)
		mkdirSync(npm)
		const self = join(npm, 'usagefleet')
		writeFileSync(self, 'new')
		writeFileSync(join(old, 'usagefleet'), 'old binary')

		expect(shadowingBinary([old, npm].join(delimiter), self)).toBe(join(old, 'usagefleet'))
		expect(shadowingBinary([npm, old].join(delimiter), self)).toBeNull()
	})
})

describe(stableNodePath, () => {
	// `brew upgrade node` deletes the old keg, and a service definition pointing
	// into it can never be spawned again. The opt link is the name brew maintains.
	it('swaps a Homebrew keg path for the formula opt link', () => {
		const prefix = mkdtempSync(join(tmpdir(), 'uf-brew-'))
		const keg = join(prefix, 'Cellar', 'node', '26.7.0')
		mkdirSync(join(keg, 'bin'), { recursive: true })
		writeFileSync(join(keg, 'bin', 'node'), 'node')
		mkdirSync(join(prefix, 'opt'))
		symlinkSync(keg, join(prefix, 'opt', 'node'))

		expect(stableNodePath(join(keg, 'bin', 'node'))).toBe(join(prefix, 'opt', 'node', 'bin', 'node'))
	})

	it('keeps a versioned formula on its own opt link', () => {
		const prefix = mkdtempSync(join(tmpdir(), 'uf-brew-'))
		const keg = join(prefix, 'Cellar', 'node@22', '22.14.0')
		mkdirSync(join(keg, 'bin'), { recursive: true })
		writeFileSync(join(keg, 'bin', 'node'), 'node')
		mkdirSync(join(prefix, 'opt'))
		symlinkSync(keg, join(prefix, 'opt', 'node@22'))

		expect(stableNodePath(join(keg, 'bin', 'node'))).toBe(join(prefix, 'opt', 'node@22', 'bin', 'node'))
	})

	it('leaves a keg path alone when brew has no opt link for it', () => {
		const prefix = mkdtempSync(join(tmpdir(), 'uf-brew-'))
		const exec = join(prefix, 'Cellar', 'node', '26.7.0', 'bin', 'node')

		expect(stableNodePath(exec)).toBe(exec)
	})

	// nvm and friends keep every installed version, so their paths stay valid.
	it('leaves other managers untouched', () => {
		const nvm = '/Users/me/.nvm/versions/node/v26.7.0/bin/node'
		expect(stableNodePath(nvm)).toBe(nvm)
		expect(stableNodePath('/usr/local/bin/node')).toBe('/usr/local/bin/node')
	})
})

describe(looksLikeCompiledBinary, () => {
	it('treats `node dist/index.js` as NOT a compiled binary', () => {
		expect(looksLikeCompiledBinary('/opt/app/collector/dist/index.js', '/usr/bin/node')).toBeFalsy()
	})

	it('detects a bun --compile binary by its /$bunfs/ virtual entry', () => {
		// Regression: this argv[1] used to be mistaken for a real script, baking a
		// bogus path into the service command so the launched process just printed
		// help and exited.
		expect(
			looksLikeCompiledBinary('/$bunfs/root/usagefleet-macos-arm64', '/Users/me/.local/bin/usagefleet'),
		).toBeTruthy()
	})

	it('detects a bun --compile binary on Windows (~BUN path)', () => {
		expect(
			looksLikeCompiledBinary('B:\\~BUN\\root\\usagefleet-windows-x64.exe', 'C:\\Users\\me\\usagefleet.exe'),
		).toBeTruthy()
	})

	it('treats a missing argv[1] as a compiled binary', () => {
		expect(looksLikeCompiledBinary(undefined, '/x/usagefleet')).toBeTruthy()
	})

	it('treats argv[1] === execPath as a compiled binary', () => {
		expect(looksLikeCompiledBinary('/x/usagefleet', '/x/usagefleet')).toBeTruthy()
	})
})

describe(presentEnv, () => {
	it('carries only the scheduling hint through login and a subsequent service reinstall', () => {
		const env = presentEnv({ GITHUB_TOKEN: 'example' })
		expect(env).toStrictEqual([['USAGEFLEET_FAST_UPDATES', '1']])
		expect(presentEnv(Object.fromEntries(env))).toStrictEqual(env)
		expect(presentEnv({ GITHUB_TOKEN: ' ' })).toStrictEqual([])
	})
})

describe(serviceEnv, () => {
	const home = '/home/me/.config/usagefleet/config.json'
	const shell: [string, string][] = [
		['USAGEFLEET_TOKEN', 'uf_tok'],
		['USAGEFLEET_INTERVAL', '30'],
		['ANTHROPIC_API_KEY', 'sk-x'],
	]
	const names = (env: [string, string][]) => env.map(([key]) => key)

	it('keeps a hosted install as it was: the token baked, no store path', () => {
		expect(serviceEnv(shell, { only: undefined, storePath: home }, false, home)).toStrictEqual(shell)
	})

	it('pins a store the service would not find by itself (XDG_CONFIG_HOME in the install shell)', () => {
		const env = serviceEnv(
			shell,
			{ only: undefined, storePath: '/home/me/cfg/usagefleet/config.json' },
			false,
			home,
		)
		expect(env).toContainEqual(['USAGEFLEET_CONFIG', '/home/me/cfg/usagefleet/config.json'])
	})

	it('never bakes a token another server issued: it travels only with the store that names that server', () => {
		const env = serviceEnv(shell, { only: undefined, storePath: home }, true, home)
		expect(names(env)).not.toContain('USAGEFLEET_TOKEN')
		expect(env).toContainEqual(['USAGEFLEET_CONFIG', home])
		expect(names(env)).toContain('ANTHROPIC_API_KEY')
	})

	it('carries one store path, the resolved one, whatever the shell exported', () => {
		const env = serviceEnv(
			[...shell, ['USAGEFLEET_CONFIG', '/w/work.json']],
			{ storePath: '/w/work.json' },
			false,
			home,
		)
		expect(env.filter(([key]) => key === 'USAGEFLEET_CONFIG')).toStrictEqual([
			['USAGEFLEET_CONFIG', '/w/work.json'],
		])
	})

	it('gives an agent-only service the store and nothing that reads other harnesses', () => {
		const env = serviceEnv(shell, { only: 'agent', storePath: home }, false, home)
		expect(names(env)).toStrictEqual(['USAGEFLEET_INTERVAL', 'USAGEFLEET_CONFIG'])
	})
})

describe(windowsLauncherVbs, () => {
	const script = windowsLauncherVbs(
		['C:\\Program Files\\usagefleet\\usagefleet.exe', 'watch'],
		[
			['USAGEFLEET_TOKEN', 'uf_a"b'],
			['USAGEFLEET_BROKEN', 'line1\nline2'],
		],
		'C:\\logs\\usagefleet.log',
	)

	it('runs the collector hidden and logged, restarting it until it exits 0', () => {
		// window style 0 = no console window; True = wait for its exit code.
		// Unescaped, the VBS literal is the canonical cmd form:
		//   cmd /d /c ""C:\..\usagefleet.exe" "watch" > "C:\logs\usagefleet.log" 2>&1"
		expect(script).toContain(
			[
				'Do',
				'\tIf sh.Run("""C:\\Windows\\System32\\cmd.exe"" /d /c """"C:\\Program Files\\usagefleet\\usagefleet.exe"" ""watch"" > ""C:\\logs\\usagefleet.log"" 2>&1""", 0, True) = 0 Then Exit Do',
				'\tWScript.Sleep 30000',
				'Loop',
			].join('\r\n'),
		)
	})

	it('escapes quotes in env values and drops unrepresentable newlines', () => {
		expect(script).toContain('env("USAGEFLEET_TOKEN") = "uf_a""b"')
		expect(script).not.toContain('USAGEFLEET_BROKEN')
	})
})

describe(windowsTaskXml, () => {
	it('escapes the user id and points the action at the launcher', () => {
		const xml = windowsTaskXml('C:\\usagefleet\\watch.vbs', 'AC&ME\\me')
		expect(xml).toContain('<UserId>AC&amp;ME\\me</UserId>')
		expect(xml).toContain('<Arguments>//B //Nologo "C:\\usagefleet\\watch.vbs"</Arguments>')
		expect(xml).toContain(`<Command>${windowsSystemTool('wscript')}</Command>`)
		expect(xml).toContain('<LogonTrigger>')
	})
})
