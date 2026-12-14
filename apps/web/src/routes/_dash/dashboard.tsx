import { useEffect, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import type { DashboardAnalysis } from '@usagefleet/server'
import { AutoRefresh } from '@/components/AutoRefresh'
import { Cockpit } from '@/components/dashboard/Cockpit'
import { api, unwrap } from '@/lib/api'

export const Route = createFileRoute('/_dash/dashboard')({
	loader: () => unwrap(api.dashboard.live.get()),
	component: DashboardPage,
})

function DashboardPage() {
	const { accounts, pool, setup } = Route.useLoaderData()
	const analysis = useAnalysis()
	return (
		<>
			{/* The live column polls on its own; this keeps the setup rail and the pool fresh. */}
			<AutoRefresh intervalMs={60_000} />
			<Cockpit accounts={accounts} analysis={analysis} setup={setup} pool={pool} />
		</>
	)
}

const ANALYSIS_REFRESH_MS = 5 * 60_000
const ANALYSIS_RETRY_MS = 10_000

/** The history and the past windows, loaded beside the page: megabytes that take
 *  seconds to scan and move once a day, so the loader does not wait for them and
 *  AutoRefresh does not fetch them again every minute. */
function useAnalysis() {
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
