import { describe, expect, it } from 'vitest'
import { jcodeGuardCommand, withJcodeGuard } from './jcode-hook.js'

const entry = jcodeGuardCommand(['/opt/node', '/lib/usagefleet/dist/index.js', 'guard', '--harness', 'jcode'])
const value = JSON.stringify(entry)

describe(jcodeGuardCommand, () => {
	it('quotes every argument the way jcode splits hook commands', () => {
		expect(jcodeGuardCommand(['/Users/a b/node', 'say "hi"\\'])).toBe('"/Users/a b/node" "say \\"hi\\"\\\\"')
	})
})

describe(withJcodeGuard, () => {
	it('adds a hooks table to a config without one', () => {
		expect(withJcodeGuard('model = "x"', entry)).toBe(`model = "x"\n\n[hooks]\npre_tool = [${value}]\n`)
		expect(withJcodeGuard('', entry)).toBe(`\n[hooks]\npre_tool = [${value}]\n`)
	})

	it('adds pre_tool to an existing hooks table, leaving its other keys alone', () => {
		const toml = '[hooks]\nturn_end = "notify"\n\n[ui]\ntheme = "dark"\n'
		expect(withJcodeGuard(toml, entry)).toBe(
			`[hooks]\npre_tool = [${value}]\nturn_end = "notify"\n\n[ui]\ntheme = "dark"\n`,
		)
		expect(withJcodeGuard('[hooks]', entry)).toBe(`[hooks]\npre_tool = [${value}]\n`)
	})

	it("keeps the user's own gates and replaces a guard from an older install", () => {
		const toml = `[hooks]\npre_tool = [\n  "~/bin/policy", # mine\n  '"/old/node" "/old/usagefleet/index.js" "guard"',\n]\npost_tool = ""\n`
		expect(withJcodeGuard(toml, entry)).toBe(`[hooks]\npre_tool = ["~/bin/policy", ${value}]\npost_tool = ""\n`)
		expect(withJcodeGuard('[hooks]\npre_tool = "~/bin/policy"\n', entry)).toBe(
			`[hooks]\npre_tool = ["~/bin/policy", ${value}]\n`,
		)
	})

	it('writes nothing new on a second install', () => {
		const once = withJcodeGuard('[hooks]\npre_tool = "~/bin/policy"\n', entry) as string
		expect(withJcodeGuard(once, entry)).toBe(once)
	})

	it('removes only the guard, and the key once nothing else is left', () => {
		const installed = withJcodeGuard('[hooks]\nturn_end = "notify"\n', entry) as string
		expect(withJcodeGuard(installed, null)).toBe('[hooks]\nturn_end = "notify"\n')
		const shared = withJcodeGuard('[hooks]\npre_tool = "~/bin/policy"\n', entry) as string
		expect(withJcodeGuard(shared, null)).toBe('[hooks]\npre_tool = ["~/bin/policy"]\n')
		expect(withJcodeGuard('model = "x"\n', null)).toBe('model = "x"\n')
	})

	it('refuses shapes it cannot edit without a TOML parser', () => {
		expect(withJcodeGuard('hooks.pre_tool = "x"\n', entry)).toBeNull()
		expect(withJcodeGuard('hooks = { pre_tool = "x" }\n', entry)).toBeNull()
		expect(withJcodeGuard('[hooks]\npre_tool = """x"""\n', entry)).toBeNull()
	})
})
