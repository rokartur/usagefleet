import { describe, expect, it } from 'vitest'
import { recordLimitSample } from '../../lib/data'
import { plausibleReset } from './limits'

describe(plausibleReset, () => {
	const now = new Date('2026-06-18T12:00:00Z')

	it('keeps a reset passed in transit and the end of a window that has just opened', () => {
		expect(plausibleReset('5h', '2026-06-18T11:59:59Z', now)).toBe('2026-06-18T11:59:59.000Z')
		expect(plausibleReset('5h', '2026-06-18T17:00:00Z', now)).toBe('2026-06-18T17:00:00.000Z')
		expect(plausibleReset('7d', '2026-06-25T12:04:00Z', now)).toBe('2026-06-25T12:04:00.000Z')
		expect(plausibleReset('1m', '2026-06-18T11:00:00Z', now)).toBe('2026-06-18T11:00:00.000Z')
	})

	it('drops a reset no window of that length could have, instead of the report', () => {
		expect(plausibleReset('5h', '2026-06-18T17:05:01Z', now)).toBeNull()
		expect(plausibleReset('7d', '2099-01-01T00:00:00Z', now)).toBeNull()
		expect(plausibleReset('5h', '2026-06-18T06:00:00Z', now)).toBeNull()
		expect(plausibleReset('1m', '2027-01-01T00:00:00Z', now)).toBeNull()
		expect(plausibleReset('1d', 'invalid', now)).toBeNull()
		expect(plausibleReset('5h', null, now)).toBeNull()
		expect(plausibleReset('999m', '2026-06-18T13:00:00Z', now)).toBeNull()
	})
})

describe(recordLimitSample, () => {
	it('skips closed and future windows before touching storage', async () => {
		const account = { id: 'test', userId: 'owner' }
		const storage = {
			delete(): never {
				throw new Error('unexpected delete')
			},
			insert(): never {
				throw new Error('unexpected write')
			},
		}
		for (const offset of [-1, 6 * 3_600_000]) {
			await expect(
				recordLimitSample(account, '5h', 1, new Date(Date.now() + offset), storage),
			).resolves.toBeUndefined()
		}
	})
})
