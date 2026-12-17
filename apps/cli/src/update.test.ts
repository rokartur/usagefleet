import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { managerBinary } from './update.js'

describe(managerBinary, () => {
	it('refuses a bare command and relative PATH entries', () => {
		expect(managerBinary(null, 'uf-missing', ['.', '', 'bin'].join(delimiter))).toBeNull()
	})

	it('prefers the owning manager beside its global install over PATH', () => {
		const root = mkdtempSync(join(tmpdir(), 'uf-update-'))
		const bin = join(root, 'bin')
		mkdirSync(bin)
		const executable = join(bin, process.platform === 'win32' ? 'uf-manager.exe' : 'uf-manager')
		writeFileSync(executable, '')
		expect(managerBinary(join(root, 'install', 'global'), 'uf-manager')).toBe(executable)
		expect(managerBinary(null, 'uf-manager', bin)).toBe(executable)
	})
})
