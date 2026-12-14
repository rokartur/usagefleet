// Screenshot fixture for the README images in .github/: the real dashboard
// components on invented data, with no auth and no database, so a capture can
// never show someone's actual usage. Dev-only — see the notFound below.
import { useEffect } from 'react'
import { createFileRoute, notFound } from '@tanstack/react-router'
import { AppShell } from '@/components/app-shell'
import { Cockpit } from '@/components/dashboard/Cockpit'
import { RecentUsage } from '@/components/dashboard/RecentUsage'
import { UsageExplorer } from '@/components/dashboard/UsageExplorer'
import { PastWindows } from '@/components/dashboard/WindowHistory'
import { dashboard, history, windows } from '@/lib/shots-fixture'

/** `?page=history` and `?page=windows` capture the other two dashboard pages. */
function validateSearch(search: Record<string, unknown>): { page?: 'history' | 'windows' } {
	return { page: search.page === 'history' || search.page === 'windows' ? search.page : undefined }
}

export const Route = createFileRoute('/shots')({
	validateSearch,
	// A deployment must not serve a page of made-up numbers under its own domain.
	beforeLoad: () => {
		if (!import.meta.env.DEV) {
			throw notFound()
		}
	},
	component: ShotsPage,
})

function ShotsPage() {
	// LiveDashboard polls /api/dashboard every 5s and sends the page to /login on
	// a 401. Answer it locally so the rig survives longer than one poll.
	useEffect(() => {
		const real = window.fetch
		// Object.assign keeps fetch's static members (Bun's types require `preconnect`).
		window.fetch = Object.assign(
			async (input: RequestInfo | URL, init?: RequestInit) =>
				String(input).includes('/api/dashboard') ? Response.json([dashboard]) : real(input, init),
			real,
		)
		return () => {
			window.fetch = real
		}
	}, [])

	const { page } = Route.useSearch()
	// Same shell as _dash.tsx, or the screenshots stop matching the app.
	return (
		<AppShell email='you@example.com' isAdmin={false} viewer={false}>
			<ShotsPageBody page={page} />
		</AppShell>
	)
}

function ShotsPageBody({ page }: { page: 'history' | 'windows' | undefined }) {
	if (page === 'history') {
		return <UsageExplorer history={history} />
	}
	if (page === 'windows') {
		return <PastWindows accounts={[dashboard]} windows={[{ accountId: dashboard.accountId, windows }]} />
	}
	return (
		<Cockpit accounts={[dashboard]} setup={null}>
			<RecentUsage history={history} />
		</Cockpit>
	)
}
