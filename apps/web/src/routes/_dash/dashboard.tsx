import { createFileRoute } from '@tanstack/react-router'
import { AutoRefresh } from '@/components/AutoRefresh'
import { Cockpit } from '@/components/dashboard/Cockpit'
import { api, unwrap } from '@/lib/api'

export const Route = createFileRoute('/_dash/dashboard')({
	loader: ({ context }) => context.live ?? unwrap(api.dashboard.live.get()),
	component: DashboardPage,
})

function DashboardPage() {
	const { accounts, pool, setup } = Route.useLoaderData()
	return (
		<>
			{/* The live column polls on its own; this keeps the setup rail and the pool fresh. */}
			<AutoRefresh intervalMs={60_000} />
			<Cockpit accounts={accounts} setup={setup} pool={pool} />
		</>
	)
}
