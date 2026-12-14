import { createFileRoute } from '@tanstack/react-router'
import { AutoRefresh } from '@/components/AutoRefresh'
import { Cockpit } from '@/components/dashboard/Cockpit'
import { RecentUsage } from '@/components/dashboard/RecentUsage'
import { useAnalysis } from '@/hooks/use-analysis'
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
			<Cockpit accounts={accounts} setup={setup} pool={pool}>
				<RecentUsage history={analysis?.history} />
			</Cockpit>
		</>
	)
}
