import { createFileRoute, Outlet } from '@tanstack/react-router'
import { AppShell } from '@/components/app-shell'
import { api, unwrap } from '@/lib/api'

/** Guards every dashboard route and hands the shell what it needs. beforeLoad,
 *  not loader: child loaders wait for it, so a failed guard never runs them. */
export const Route = createFileRoute('/_dash')({
	beforeLoad: () => unwrap(api.shell.get()),
	component: DashLayout,
})

function DashLayout() {
	const { email, isAdmin, viewer } = Route.useRouteContext()
	return (
		<AppShell email={email} isAdmin={isAdmin} viewer={viewer}>
			<Outlet />
		</AppShell>
	)
}
