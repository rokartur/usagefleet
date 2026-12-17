import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { filePath } from './spa'

describe(filePath, () => {
	const root = resolve(process.env.WEB_DIST ?? '../web/dist')

	it('resolves a path inside the build, percent-decoded', () => {
		expect(filePath('/assets/app%20v1.js')).toBe(resolve(root, 'assets/app v1.js'))
	})

	it('refuses a path that climbs out of the build', () => {
		expect(filePath('/..%2F..%2Fetc/passwd')).toBeNull()
		expect(filePath('/%2e%2e/%2e%2e/etc/passwd')).toBeNull()
		expect(filePath('/')).toBeNull()
	})

	it('answers null, not an exception, for broken percent-encoding', () => {
		expect(filePath('/%E0%A4%A')).toBeNull()
	})
})
