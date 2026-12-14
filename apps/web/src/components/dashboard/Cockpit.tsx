import { useState } from 'react'
import type { ComponentProps, ReactNode } from 'react'
import { SkeletonPlaceholder } from '@rokartur/ui/skeleton'
import type { DashboardAnalysis, DashboardDTO } from '@usagefleet/server'
import { useTranslations } from 'use-intl'
import { UsageExplorer } from '@/components/dashboard/UsageExplorer'
import { WindowHistory } from '@/components/dashboard/WindowHistory'
import { accountKey, LiveDashboard } from '@/components/LiveDashboard'
import type { SetupState } from '@/components/LiveDashboard'

/** The dashboard layout: the live section for one account on top, the analysis
 *  under it. The page owns which account is shown so both follow the same one.
 *  Shared by the user's dashboard and the admin's view of it. */
export function Cockpit({
	accounts,
	analysis,
	setup,
	poll,
	notConnected,
	pool,
}: {
	accounts: DashboardDTO[]
	/** Undefined while it loads: it arrives after the live cards. */
	analysis: DashboardAnalysis | undefined
	setup: SetupState | null
	poll?: boolean
	/** Shown in place of the setup rail while no account has reported limits. */
	notConnected?: ReactNode
	pool?: ComponentProps<typeof LiveDashboard>['pool']
}) {
	const t = useTranslations('common')
	const [selected, setSelected] = useState<string | null>(null)
	const current = accounts.find(a => accountKey(a) === selected) ?? accounts[0]

	const live = (
		<LiveDashboard
			initial={accounts}
			setup={setup}
			selected={selected}
			onSelect={setSelected}
			poll={poll}
			pool={pool}
		/>
	)
	// Nothing has reported limits yet: the setup rail takes the top, and whatever
	// usage already arrived stacks under it.
	const connected = accounts.some(a => a.connected)
	return (
		<div className='flex flex-col gap-6'>
			{connected ? live : (notConnected ?? live)}
			{analysis ? (
				<Analysis analysis={analysis} current={current} labelled={accounts.length > 1} />
			) : (
				<SkeletonPlaceholder label={t('loading')} lines={6} />
			)}
		</div>
	)
}

function Analysis({
	analysis: { history, windows: perAccount },
	current,
	labelled,
}: {
	analysis: DashboardAnalysis
	current: DashboardDTO | undefined
	/** Several accounts: the past windows say whose they are. */
	labelled: boolean
}) {
	const t = useTranslations('dash.overview')
	const windows = (perAccount.find(w => w.accountId === current?.accountId) ?? perAccount[0])?.windows
	return (
		<>
			{history.rows.length > 0 && <UsageExplorer history={history} />}
			{/* Past windows only show up once the account has closed one. */}
			{current &&
				windows &&
				((current.hasFiveHour && windows.sessions.length > 0) || windows.weeks.length > 0) && (
					<WindowHistory
						history={windows}
						hasFiveHour={current.hasFiveHour}
						account={labelled ? (current.accountLabel ?? t('unidentifiedAccount')) : undefined}
					/>
				)}
		</>
	)
}
