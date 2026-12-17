import { describe, expect, it } from 'vitest'
import { keychainCommand } from './claude-creds.js'

describe(keychainCommand, () => {
	it('quotes the blob for one `security -i` line, so it never reaches argv', () => {
		const json = JSON.stringify({ accessToken: 'a"b\\c', expiresAt: 1 })
		expect(keychainCommand(json, 'me')).toBe(
			'add-generic-password -U -s "Claude Code-credentials" -a "me" -w "{\\"accessToken\\":\\"a\\\\\\"b\\\\\\\\c\\",\\"expiresAt\\":1}"\n',
		)
	})

	it('declines a blob one line cannot carry, leaving it to the argv form', () => {
		expect(keychainCommand('x'.repeat(4000), 'me')).toBeNull()
		expect(keychainCommand('{"a":1}', 'me\nadd-generic-password')).toBeNull()
	})
})
