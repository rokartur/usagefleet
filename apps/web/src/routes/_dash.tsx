import { createFileRoute, Outlet } from '@tanstack/react-router'
import { AppShell } from '@/components/app-shell'
import { api, unwrap } from '@/lib/api'

/** Guards every dashboard route and hands the shell what it needs. beforeLoad,
 *  not loader: child loaders wait for it, so a failed guard never runs them. */
export const Route = createFileRoute('/_dash')({
	beforeLoad: async ({ location }) => {
		// The overview already authenticates the request. Reuse its navigation data.
		if (location.pathname === '/dashboard') {
			const live = await unwrap(api.dashboard.live.get())
			return { ...live.shell, live }
		}
		return { ...(await unwrap(api.shell.get())), live: undefined }
	},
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
