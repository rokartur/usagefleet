import { createFileRoute, redirect } from '@tanstack/react-router'

// Settings moved into /account.
export const Route = createFileRoute('/_dash/settings')({
	beforeLoad: () => {
		throw redirect({ to: '/account', replace: true })
	},
})
