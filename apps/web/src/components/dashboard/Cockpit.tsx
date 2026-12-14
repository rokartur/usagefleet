import type { ComponentProps, ReactNode } from 'react'
import type { DashboardDTO, HistoryDTO } from '@usagefleet/server'
import { LiveDashboard } from '@/components/LiveDashboard'
import type { SetupState } from '@/components/LiveDashboard'

/** The overview: the live section, then whatever the page puts under it. Shared by
 *  the user's dashboard, the admin's view of it and the screenshot fixture. */
export function Cockpit({
	accounts,
	setup,
	poll,
	notConnected,
	pool,
	history,
	children,
}: {
	accounts: DashboardDTO[]
	setup: SetupState | null
	poll?: boolean
	/** Shown in place of the setup rail while no account has reported limits. */
	notConnected?: ReactNode
	pool?: ComponentProps<typeof LiveDashboard>['pool']
	/** Feeds the trend; undefined while it loads. */
	history?: HistoryDTO
	children?: ReactNode
}) {
	const live = <LiveDashboard initial={accounts} setup={setup} poll={poll} pool={pool} history={history} />
	// Nothing has reported limits yet: the setup rail takes the top, and whatever
	// usage already arrived stacks under it.
	const connected = accounts.some(a => a.connected)
	return (
		<div className='flex flex-col gap-4'>
			{connected ? live : (notConnected ?? live)}
			{children}
		</div>
	)
}
