import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from './atomic-write.js'
import { defaultJcodeSessionsDir, defaultPjSessionsDir } from './paths.js'
import { step, tilde, warn } from './ui.js'

/** jcode and its fork pj have no prompt hook. Their one gate is `pre_tool`, run before
 *  every tool call, where exit 2 refuses the call: over budget the model can still
 *  answer in text but can no longer act. The entry lives in `[hooks]` of config.toml,
 *  with the same lifecycle as the Claude hook. */
const GUARD_ENTRY = /usagefleet.*\bguard\b/

const HARNESSES = [
	{ harness: 'jcode', home: () => dirname(defaultJcodeSessionsDir()) },
	{ harness: 'pj', home: () => dirname(defaultPjSessionsDir()) },
] as const

/** jcode splits a hook shell-style and runs it without a shell; inside double quotes a
 *  backslash escapes any character (parse_hook_command in jcode-terminal-launch). */
export function jcodeGuardCommand(program: string[]): string {
	return program.map(arg => `"${arg.replaceAll(/[\\"]/g, '\\$&')}"`).join(' ')
}

/** `toml` with `pre_tool` holding `entry` as its last command and no older guard, or
 *  without any guard when `entry` is null. Every other command and key keeps its text.
 *  Null when the file sets hooks in a shape this cannot edit safely. */
export function withJcodeGuard(toml: string, entry: string | null): string | null {
	if (/^[ \t]*hooks[ \t]*[.=]/m.test(toml)) {
		return null // dotted `hooks.pre_tool` or an inline `hooks = {}` table
	}
	const header = /^[ \t]*\[[ \t]*hooks[ \t]*\][ \t]*(?:#.*)?$/m.exec(toml)
	const line = entry === null ? '' : `pre_tool = [${JSON.stringify(entry)}]\n`
	if (!header) {
		return entry === null ? toml : `${toml}${toml === '' || toml.endsWith('\n') ? '' : '\n'}\n[hooks]\n${line}`
	}
	const sectionStart = header.index + header[0].length + 1
	const next = /^[ \t]*\[/m.exec(toml.slice(sectionStart))
	const sectionEnd = next ? sectionStart + next.index : toml.length
	const key = /^[ \t]*pre_tool[ \t]*=[ \t]*/m.exec(toml.slice(sectionStart, sectionEnd))
	if (!key) {
		const before = toml.slice(0, sectionStart)
		return entry === null ? toml : `${before}${before.endsWith('\n') ? '' : '\n'}${line}${toml.slice(sectionStart)}`
	}
	const keyStart = sectionStart + key.index
	const value = scanValue(toml, keyStart + key[0].length)
	if (!value) {
		return null
	}
	const items = value.items.filter(item => !GUARD_ENTRY.test(item))
	if (entry !== null) {
		items.push(JSON.stringify(entry))
	}
	if (items.length === 0) {
		const lineEnd = toml.indexOf('\n', value.end)
		return toml.slice(0, keyStart) + (lineEnd === -1 ? '' : toml.slice(lineEnd + 1))
	}
	return `${toml.slice(0, keyStart + key[0].length)}[${items.join(', ')}]${toml.slice(value.end)}`
}

/** A TOML string or array of strings starting at `i`: where it ends and each string as
 *  written. Null for anything else (multi-line strings, numbers, nested arrays). */
function scanValue(text: string, start: number): { end: number; items: string[] } | null {
	const items: string[] = []
	let i = start
	let depth = 0
	while (i < text.length) {
		const c = text[i]
		if (c === '"' || c === "'") {
			if (text.startsWith(c.repeat(3), i)) {
				return null
			}
			const quoted = c === '"' ? /"(?:[^"\\\n]|\\.)*"/y : /'[^'\n]*'/y
			quoted.lastIndex = i
			const match = quoted.exec(text)
			if (!match) {
				return null
			}
			items.push(match[0])
			i += match[0].length
			if (depth === 0) {
				return { end: i, items }
			}
		} else if (c === '[' && depth === 0) {
			depth = 1
			i++
		} else if (c === ']' && depth === 1) {
			return { end: i + 1, items }
		} else if (c === '#' && depth === 1) {
			const lineEnd = text.indexOf('\n', i)
			i = lineEnd === -1 ? text.length : lineEnd
		} else if (depth === 1 && /[\s,]/.test(c)) {
			i++
		} else {
			return null
		}
	}
	return null
}

/** Skips a harness whose home is absent rather than conjuring a tree it never made.
 *  `--config` carries USAGEFLEET_CONFIG, as for the Claude hook (hook.ts guardHook). */
export function installJcodeGuards(program: string[]): void {
	const config = process.env.USAGEFLEET_CONFIG ? ['--config', process.env.USAGEFLEET_CONFIG] : []
	for (const { harness, home } of HARNESSES) {
		if (existsSync(home())) {
			writeGuard(join(home(), 'config.toml'), jcodeGuardCommand([...program, '--harness', harness, ...config]))
		}
	}
}

export function uninstallJcodeGuards(): void {
	for (const { home } of HARNESSES) {
		const path = join(home(), 'config.toml')
		if (existsSync(path)) {
			writeGuard(path, null)
		}
	}
}

/** Every watch tick reinstalls, so a file this cannot edit is reported once per run. */
const reported = new Set<string>()

function writeGuard(path: string, entry: string | null): void {
	let current = ''
	try {
		current = readFileSync(path, 'utf-8')
	} catch {
		/* no config yet */
	}
	const next = withJcodeGuard(current, entry)
	if (next === null) {
		if (reported.has(path)) {
			return
		}
		reported.add(path)
		console.log(warn('hook', `${tilde(path)} sets hooks in a shape usagefleet cannot edit · add the guard by hand`))
		return
	}
	if (next === current) {
		return
	}
	writeFileAtomic(path, next)
	console.log(step(entry === null ? 'removed' : 'hook', `jcode tool guard · ${tilde(path)}`))
}
