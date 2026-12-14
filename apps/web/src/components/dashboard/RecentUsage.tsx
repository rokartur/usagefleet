import { SkeletonPlaceholder } from '@rokartur/ui/skeleton'
import { SparklineHeader, SparklinePlot, SparklineRoot } from '@rokartur/ui/sparkline'
import { Link } from '@tanstack/react-router'
import type { HistoryDTO } from '@usagefleet/server'
import { formatTokens, formatUsd } from '@usagefleet/shared/format'
import { billableTokens, bucketKeys, utcDay } from '@usagefleet/shared/usage'
import { useTranslations } from 'use-intl'

const DAYS = 30
const DAY_MS = 864e5
const daysAgo = (n: number) => utcDay(new Date(Date.now() - n * DAY_MS))

/** The last 30 days in one line, against the 30 before them; the explorer on /history has the rest.
 *  `history` is undefined while it loads: it arrives after the live cards. */
export function RecentUsage({ history }: { history: HistoryDTO | undefined }) {
	const t = useTranslations('dash.usage')
	const tCommon = useTranslations('common')
	const tOverview = useTranslations('dash.overview')
	if (!history) {
		return <SkeletonPlaceholder label={tCommon('loading')} lines={4} />
	}
	if (history.rows.length === 0) {
		return null
	}
	const today = utcDay(new Date())
	const from = daysAgo(DAYS - 1)
	const before = daysAgo(2 * DAYS - 1)

	const perDay = new Map<string, number>()
	let tokens = 0
	let cost = 0
	let previous = 0
	for (const r of history.rows) {
		if (r.day >= from && r.day <= today) {
			perDay.set(r.day, (perDay.get(r.day) ?? 0) + billableTokens(r))
			tokens += billableTokens(r)
			cost += r.costUsd
		} else if (r.day >= before && r.day < from) {
			previous += billableTokens(r)
		}
	}
	const days = bucketKeys(from, today, false)
	const change = previous > 0 ? Math.round((tokens / previous - 1) * 100) : null

	return (
		<section className='min-w-0 rounded-(--radius-surface) border bg-surface p-4'>
			<SparklineRoot
				data={days.map(d => perDay.get(d) ?? 0)}
				labels={days}
				label={`${t('period30d')} · ${t('metricBillable')}`}
				value={formatTokens(tokens)}
				change={
					change === null
						? undefined
						: `${change > 0 ? '+' : ''}${change}% ${t('vsPreviousDays', { count: DAYS })}`
				}
				formatValue={formatTokens}
				width={800}
				height={64}
				className='w-full'
			>
				<SparklineHeader />
				<SparklinePlot />
			</SparklineRoot>
			<div className='mt-3 flex flex-wrap items-baseline justify-between gap-2 text-xs text-secondary'>
				<span>
					{t('cost')} <span className='text-foreground tabular-nums'>{formatUsd(cost)}</span>
				</span>
				<Link to='/history' className='underline-offset-2 hover:text-foreground hover:underline'>
					{tOverview('fullHistory')}
				</Link>
			</div>
		</section>
	)
}
