import { useTranslations } from 'use-intl'
import { Meter } from '@/components/LiveDashboard'
import type { PoolView } from '@/components/PoolAccounts'
import { ResetCountdown } from '@/components/ResetCountdown'
import { Section } from '@/components/usage-ui'

const PALETTE = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-4)']

/** Each provider's pooled accounts as one allowance: two Claude accounts hold 200%, cut by account. */
export function PoolMeters({ accounts }: { accounts: PoolView['accounts'] }) {
	const t = useTranslations('dash.pool')
	const tOverview = useTranslations('dash.overview')
	const tUsage = useTranslations('dash.usage')
	const providers = [...new Set(accounts.map(a => a.provider))]
	// One account's meter already sits in the live section above.
	const pooled = providers
		.map(provider => ({ own: accounts.filter(a => a.provider === provider), provider }))
		.filter(p => p.own.length > 1)
	if (pooled.length === 0) {
		return null
	}
	return (
		<Section title={t('title')}>
			<div className='grid grid-cols-[repeat(auto-fit,minmax(15rem,1fr))] gap-x-8 gap-y-6'>
				{pooled.flatMap(({ own, provider }) => [
					<PoolMeter
						key={`${provider}-5h`}
						label={`${t(`provider.${provider}`)} · ${tOverview('fiveHourSession')}`}
						accounts={own}
						window='fiveHour'
					/>,
					<PoolMeter
						key={`${provider}-7d`}
						label={`${t(`provider.${provider}`)} · ${tUsage('weekly')}`}
						accounts={own}
						window='sevenDay'
					/>,
				])}
			</div>
		</Section>
	)
}

function PoolMeter({
	label,
	accounts,
	window,
}: {
	label: string
	accounts: PoolView['accounts']
	window: 'fiveHour' | 'sevenDay'
}) {
	const segments = accounts.map((a, i) => ({
		color: PALETTE[i % PALETTE.length],
		id: a.id,
		label: a.name,
		value: window === 'fiveHour' ? a.fiveHourPct : a.sevenDayPct,
	}))
	const resets = accounts
		.map(a => (window === 'fiveHour' ? a.resetsAt : a.weekResetsAt))
		.filter(at => at !== null)
		.toSorted()
	return (
		<Meter
			label={label}
			pct={segments.reduce((sum, s) => sum + s.value, 0)}
			limit={accounts.length * 100}
			resets={<ResetCountdown resetsAt={resets[0] ?? null} />}
			segments={segments}
		/>
	)
}
