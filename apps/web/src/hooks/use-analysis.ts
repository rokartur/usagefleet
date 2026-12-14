import { useEffect, useState } from 'react'
import type { DashboardAnalysis } from '@usagefleet/server'
import { api } from '@/lib/api'

const ANALYSIS_REFRESH_MS = 5 * 60_000
const ANALYSIS_RETRY_MS = 10_000

/** The history and the past windows, loaded beside the page: megabytes that take
 *  seconds to scan and move once a day, so no loader waits for them and
 *  AutoRefresh does not fetch them again every minute. Undefined until the first answer. */
export function useAnalysis() {
	const [analysis, setAnalysis] = useState<DashboardAnalysis>()
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined
		let unmounted = false
		const load = async () => {
			// A hidden tab waits, and loads within one retry of coming back.
			const data = document.visibilityState === 'visible' ? (await api.dashboard.analysis.get()).data : null
			if (unmounted) {
				return
			}
			if (data) {
				setAnalysis(data)
			}
			// A failed load keeps what is on screen; the session poll owns the 401.
			timer = setTimeout(load, data ? ANALYSIS_REFRESH_MS : ANALYSIS_RETRY_MS)
		}
		load()
		return () => {
			unmounted = true
			clearTimeout(timer)
		}
	}, [])
	return analysis
}
