// Screenshot fixture for the README images in .github/: the real dashboard
// components on invented data, with no auth and no database, so a capture can
// never show someone's actual usage. Dev-only — see the notFound below.
import { useEffect } from 'react'
import { createFileRoute, notFound } from '@tanstack/react-router'
import { AppShell } from '@/components/app-shell'
import { Cockpit } from '@/components/dashboard/Cockpit'
import { dashboard, history, windows } from '@/lib/shots-fixture'

export const Route = createFileRoute('/shots')({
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

	// Same shell as _dash.tsx, or the screenshots stop matching the app.
	return (
		<AppShell email='you@example.com' isAdmin={false} viewer={false}>
			<Cockpit
				accounts={[dashboard]}
				analysis={{ history, windows: [{ accountId: dashboard.accountId, windows }] }}
				setup={null}
			/>
		</AppShell>
	)
}
