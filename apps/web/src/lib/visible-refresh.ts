/** A tab returning after a missed tick catches up once and starts a fresh interval.
 *  A brief tab switch leaves the existing timer alone. */
export function visibleRefresh(intervalMs: number, refresh: (resumed: boolean) => Promise<void>) {
	let busy = false
	let due = Date.now() + intervalMs
	const run = async (resumed: boolean) => {
		if (busy || document.visibilityState !== 'visible' || !navigator.onLine) {
			return
		}
		busy = true
		due = Date.now() + intervalMs
		try {
			await refresh(resumed)
		} finally {
			busy = false
		}
	}
	const tick = () => run(false)
	let timer = setInterval(tick, intervalMs)
	const resume = () => {
		if (document.visibilityState === 'visible' && Date.now() >= due) {
			clearInterval(timer)
			timer = setInterval(tick, intervalMs)
			run(true)
		}
	}
	document.addEventListener('visibilitychange', resume)
	return () => {
		clearInterval(timer)
		document.removeEventListener('visibilitychange', resume)
	}
}
