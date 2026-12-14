import { createFileRoute } from '@tanstack/react-router'
import { AutoRefresh } from '@/components/AutoRefresh'
import { Cockpit } from '@/components/dashboard/Cockpit'
import { api, unwrap } from '@/lib/api'

export const Route = createFileRoute('/_dash/dashboard')({
	loader: () => unwrap(api.dashboard.get()),
	component: DashboardPage,
})

function DashboardPage() {
	const { accounts, history, pool, setup } = Route.useLoaderData()
	return (
		<>
			{/* The live column polls on its own; this keeps the history chart fresh. */}
			<AutoRefresh intervalMs={60_000} />
			<Cockpit accounts={accounts} history={history} setup={setup} pool={pool} />
		</>
	)
}
