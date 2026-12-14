import { describe, expect, it, vi } from 'vitest'
import { fitsLimit, parseDeviceLimit } from './device-limit'

vi.mock(import('../db'), () => ({ db: {} as never }))

describe('device limit', () => {
	it('admits every device when no limit is set', () => {
		expect(fitsLimit(0, null)).toBeTruthy()
		expect(fitsLimit(500, null)).toBeTruthy()
	})

	it('parks the devices created after the limit was filled', () => {
		expect(fitsLimit(1, 2)).toBeTruthy()
		expect(fitsLimit(2, 2)).toBeFalsy()
		expect(fitsLimit(0, 0)).toBeFalsy()
	})

	it('reads a blank or junk admin field as no limit and clamps the rest', () => {
		expect(parseDeviceLimit('')).toBeNull()
		expect(parseDeviceLimit('  ')).toBeNull()
		expect(parseDeviceLimit('abc')).toBeNull()
		expect(parseDeviceLimit('3.9')).toBe(3)
		expect(parseDeviceLimit('-4')).toBe(0)
		expect(parseDeviceLimit('8000')).toBe(1000)
	})
})
