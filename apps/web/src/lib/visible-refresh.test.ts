import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { visibleRefresh } from './visible-refresh'

beforeEach(() => {
	vi.useFakeTimers()
	vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
	vi.stubGlobal('navigator', { onLine: true })
})

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

function visibility(state: DocumentVisibilityState) {
	Object.assign(document, { visibilityState: state })
	document.dispatchEvent(new Event('visibilitychange'))
}

test('keeps the original deadline on brief switches, then catches up once after a missed tick', async () => {
	const refresh = vi.fn(async (_resumed: boolean) => {})
	const stop = visibleRefresh(5000, refresh)
	visibility('hidden')
	await vi.advanceTimersByTimeAsync(4000)
	visibility('visible')
	expect(refresh).not.toHaveBeenCalled()
	await vi.advanceTimersByTimeAsync(1000)
	expect(refresh.mock.calls).toStrictEqual([[false]])
	visibility('hidden')
	await vi.advanceTimersByTimeAsync(9500)
	visibility('visible')
	await vi.advanceTimersByTimeAsync(500)
	expect(refresh.mock.calls).toStrictEqual([[false], [true]])
	await vi.advanceTimersByTimeAsync(4500)
	expect(refresh.mock.calls).toStrictEqual([[false], [true], [false]])
	stop()
	await vi.advanceTimersByTimeAsync(6000)
	visibility('visible')
	expect(refresh).toHaveBeenCalledTimes(3)
})

test('skips offline ticks and never overlaps a slow request', async () => {
	const pending = Promise.withResolvers<undefined>()
	const refresh = vi.fn(() => pending.promise)
	const stop = visibleRefresh(1000, refresh)
	Object.assign(navigator, { onLine: false })
	await vi.advanceTimersByTimeAsync(1000)
	expect(refresh).not.toHaveBeenCalled()
	Object.assign(navigator, { onLine: true })
	await vi.advanceTimersByTimeAsync(3000)
	visibility('visible')
	expect(refresh).toHaveBeenCalledOnce()
	pending.resolve(undefined)
	await vi.advanceTimersByTimeAsync(1000)
	expect(refresh).toHaveBeenCalledTimes(2)
	stop()
})
