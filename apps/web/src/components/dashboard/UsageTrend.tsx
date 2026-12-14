import type { KeyboardEvent, ReactNode } from 'react'
import { TooltipContent, TooltipRoot, TooltipTrigger } from '@rokartur/ui/tooltip'
import { formatTokens, formatUsd } from '@usagefleet/shared/format'
import { bucketLabel } from '@usagefleet/shared/usage'
import { cn } from 'cn'
import { useLocale, useTranslations } from 'use-intl'
import { PANEL } from '@/components/usage-ui'
import { axisTicks } from '@/lib/usage-view'
import type { Metric, usageView } from '@/lib/usage-view'

type RawView = NonNullable<ReturnType<typeof usageView>>
/** A {@link usageView} whose series carry the name and color they are drawn with. */
export type TrendView = Omit<RawView, 'series'> & {
	series: (RawView['series'][number] & { label: string; color: string })[]
}

export const formatMetric = (v: number, m: Metric) => (m === 'cost' ? formatUsd(v) : formatTokens(v))

/** One period as a card: four headline figures over a column per day (or month), every column stacked by series. */
export function UsageTrend({
	view,
	metric,
	metricLabel,
	title,
	actions,
}: {
	view: TrendView
	metric: Metric
	metricLabel: string
	title: string
	actions?: ReactNode
}) {
	const t = useTranslations('dash.usage')
	const locale = useLocale()
	const label = (key: string) => bucketLabel(key, locale)
	const format = (v: number) => formatMetric(v, metric)
	const ticks = axisTicks(view.busiest.sum)
	const top = ticks.at(-1) || 1
	const mean = view.sum.metric / view.buckets.length
	const labelEvery = Math.ceil(view.buckets.length / 6)

	return (
		<section className={cn(PANEL, 'flex flex-col')}>
			<div className='flex min-h-13 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b px-5 py-2.5'>
				<h2 className='text-sm font-medium'>
					{title}{' '}
					<span className='font-normal text-secondary'>
						{label(view.start)} – {label(view.end)}
					</span>
				</h2>
				{actions}
			</div>
			<dl className='grid grid-cols-2 border-b md:grid-cols-4 [&>div]:border-(--border-subtle) md:[&>div+div]:border-l max-md:[&>div:nth-child(even)]:border-l max-md:[&>div:nth-child(n+3)]:border-t'>
				<Kpi
					label={metricLabel}
					value={format(view.sum.metric)}
					context={
						view.comparable ? (
							<>
								<Change now={view.sum.metric} before={view.sum.previous} />{' '}
								{t('vsPreviousDays', { count: view.span })}
							</>
						) : (
							t('perDay', { amount: format(view.sum.metric / view.span) })
						)
					}
				/>
				<Kpi
					label={t('cost')}
					value={formatUsd(view.sum.cost)}
					context={t('perDay', { amount: formatUsd(view.sum.cost / view.span) })}
				/>
				<Kpi
					label={t('activeDays')}
					value={String(view.activeDays)}
					context={t('ofDays', { count: view.span })}
				/>
				<Kpi
					label={view.monthly ? t('busiestMonth') : t('busiestDay')}
					value={format(view.busiest.sum)}
					context={label(view.busiest.key)}
				/>
			</dl>
			{/* The plot takes whatever height the card is stretched to, and 13rem when nothing stretches it. */}
			<div className='grid flex-1 grid-cols-[auto_minmax(0,1fr)] grid-rows-[minmax(13rem,1fr)_auto] gap-x-3 gap-y-2 px-5 pt-6 pb-4 text-xs leading-3 text-(--text-muted) tabular-nums'>
				{/* Labels are 12px tall and the column overhangs the plot by 6px, so each sits on its gridline. */}
				<div className='-my-1.5 flex flex-col-reverse justify-between text-right' aria-hidden>
					{ticks.map(v => (
						<span key={v}>{format(v).replace('.0k', 'k')}</span>
					))}
				</div>
				<div className='relative'>
					{ticks.map(v => (
						<span
							key={v}
							className='absolute inset-x-0 border-t border-(--border-subtle) first:border-border'
							style={{ bottom: `${(v / top) * 100}%` }}
							aria-hidden
						/>
					))}
					<fieldset
						aria-label={`${metricLabel}, ${view.monthly ? t('trendMonthly') : t('trendDaily')}`}
						className='absolute inset-0 flex min-w-0 items-end gap-[3px]'
					>
						{view.buckets.map((b, i) => (
							<TooltipRoot key={b.key}>
								<TooltipTrigger>
									<button
										type='button'
										// One tab stop for the chart; the arrow keys walk its columns.
										tabIndex={i === 0 ? 0 : -1}
										onKeyDown={focusNeighbourColumn}
										aria-label={`${label(b.key)}: ${format(b.sum)}`}
										className='group flex h-full min-w-0 flex-1 flex-col justify-end rounded-[3px] outline-offset-2'
									>
										<span
											className='flex flex-col-reverse gap-px overflow-hidden rounded-t-[3px] transition-opacity duration-(--duration-fast) group-hover:opacity-75 motion-reduce:transition-none'
											style={{ height: `${(b.sum / top) * 100}%` }}
										>
											{view.series.map(s => {
												const value = b.values.get(s.key) ?? 0
												return value > 0 ? (
													<span
														key={s.key}
														className='min-h-px basis-0'
														style={{ backgroundColor: s.color, flexGrow: value }}
													/>
												) : null
											})}
										</span>
									</button>
								</TooltipTrigger>
								<TooltipContent>
									<span className='grid grid-cols-[auto_auto] gap-x-4 tabular-nums'>
										<span className='col-span-2 text-secondary'>{label(b.key)}</span>
										{view.series.map(s => {
											const value = b.values.get(s.key) ?? 0
											return value > 0 ? (
												<span key={s.key} className='col-span-2 grid grid-cols-subgrid'>
													<span className='flex items-center gap-1.5'>
														<span
															className='size-2 rounded-full'
															style={{ backgroundColor: s.color }}
															aria-hidden
														/>
														{s.label}
													</span>
													<span className='text-right'>{format(value)}</span>
												</span>
											) : null
										})}
									</span>
								</TooltipContent>
							</TooltipRoot>
						))}
					</fieldset>
					<span
						className='pointer-events-none absolute inset-x-0 flex justify-end border-t border-dashed border-secondary'
						style={{ bottom: `${(mean / top) * 100}%` }}
					>
						<span className='-mt-2 mr-1 rounded-[4px] bg-surface px-1.5 py-0.5 text-secondary'>
							{view.monthly ? t('averageMonthly') : t('averageDaily')} {format(mean)}
						</span>
					</span>
				</div>
				<div className='col-start-2 flex gap-[3px]' aria-hidden>
					{view.buckets.map((b, i) => (
						<span key={b.key} className='min-w-0 flex-1 whitespace-nowrap'>
							{i % labelEvery === 0 && label(b.key)}
						</span>
					))}
				</div>
			</div>
		</section>
	)
}

function focusNeighbourColumn(event: KeyboardEvent<HTMLButtonElement>) {
	const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key]
	if (!step) {
		return
	}
	// By index: an open tooltip renders between two columns, so the sibling is not the next one.
	const columns = [...(event.currentTarget.parentElement?.querySelectorAll('button') ?? [])]
	columns[columns.indexOf(event.currentTarget) + step]?.focus()
}

function Kpi({ label, value, context }: { label: string; value: string; context: ReactNode }) {
	return (
		<div className='min-w-0 px-5 py-4'>
			<dt className='truncate text-xs text-secondary'>{label}</dt>
			<dd className='mt-1 font-display text-xl font-medium tabular-nums'>{value}</dd>
			<dd className='text-xs text-(--text-muted)'>{context}</dd>
		</div>
	)
}

/** Change against the same number of days just before the period. Neutral colour: red means an overrun elsewhere, and more usage is neither good nor bad. */
export function Change({ now, before }: { now: number; before: number }) {
	const t = useTranslations('dash.usage')
	if (before <= 0) {
		return <span className='text-(--text-muted)'>{now > 0 ? t('new') : ''}</span>
	}
	const pct = Math.round((now / before - 1) * 100)
	return <span className='tabular-nums'>{pct > 0 ? `+${pct}%` : `${pct}%`}</span>
}
