import { useEffect, useState } from 'react'

const ANALYSIS_REFRESH_MS = 5 * 60_000
const ANALYSIS_RETRY_MS = 10_000

/** Each page starts only its own scan after rendering. Pass a stable request
 *  function so a render doesn't restart the five-minute refresh interval. */
export function useAnalysis<T>(request: () => Promise<{ data: T | null }>) {
	const [analysis, setAnalysis] = useState<T>()
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined
		let unmounted = false
		const load = async () => {
			// A hidden tab waits, and loads within one retry of coming back.
			const data = navigator.onLine && document.visibilityState === 'visible' ? (await request()).data : null
			if (unmounted) {
				return
			}
			if (data) {
				setAnalysis(data)
			}
			// Keep the previous result on a transient failure.
			timer = setTimeout(load, data ? ANALYSIS_REFRESH_MS : ANALYSIS_RETRY_MS)
		}
		load()
		return () => {
			unmounted = true
			clearTimeout(timer)
		}
	}, [request])
	return analysis
}
