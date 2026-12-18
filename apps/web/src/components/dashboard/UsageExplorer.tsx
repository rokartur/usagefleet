import { useState } from 'react'
import type { CSSProperties } from 'react'
import { EmptyStateBody, EmptyStateDescription, EmptyStateRoot, EmptyStateTitle } from '@rokartur/ui/empty-state'
import { Input } from '@rokartur/ui/input'
import {
	MultiSelectClear,
	MultiSelectControl,
	MultiSelectLabel,
	MultiSelectList,
	MultiSelectRoot,
	MultiSelectTrigger,
} from '@rokartur/ui/multi-select'
import { SegmentedControlList, SegmentedControlRoot } from '@rokartur/ui/segmented-control'
import {
	SelectControl,
	SelectDescription,
	SelectLabel,
	SelectPopup,
	SelectRoot,
	SelectTrigger,
} from '@rokartur/ui/select'
import { SparklinePlot, SparklineRoot } from '@rokartur/ui/sparkline'
import { SplitBarHeader, SplitBarLabels, SplitBarLegend, SplitBarRoot, SplitBarTrack } from '@rokartur/ui/split-bar'
import type { HistoryDTO, HistoryRow } from '@usagefleet/server'
import { formatPct, formatUsd } from '@usagefleet/shared/format'
import { bucketKeys, modelLabel, utcDay } from '@usagefleet/shared/usage'
import { cn } from 'cn'
import { useLocale, useTranslations } from 'use-intl'
import { ActivityHeatmap } from '@/components/activity-heatmap'
import { Change, formatMetric, UsageTrend } from '@/components/dashboard/UsageTrend'
import { PANEL } from '@/components/usage-ui'
import { daysAgo, DIMENSIONS, keyOf, METRICS, metricValue, periodBounds, PERIODS, usageView } from '@/lib/usage-view'
import type { Dim, Metric, PeriodKey } from '@/lib/usage-view'

const HEATMAP_DAYS = 13 * 7
/** Catalog key for each select option, so the label lookups stay exhaustive:
 *  adding a period or metric above fails to compile until it is named here. */
const PERIOD_KEY = {
	'7d': 'period7d',
	'30d': 'period30d',
	'90d': 'period90d',
	all: 'periodAll',
	custom: 'periodCustom',
	month: 'periodMonth',
	today: 'periodToday',
} as const satisfies Record<PeriodKey, string>

const DIM_KEY = {
	device: 'dimDevice',
	group: 'dimGroup',
	model: 'dimModel',
	source: 'dimSource',
} as const satisfies Record<Dim, string>

const METRIC_KEY = {
	billable: 'metricBillable',
	cacheRead: 'metricCacheRead',
	cost: 'metricCost',
	input: 'metricInput',
	output: 'metricOutput',
	total: 'metricTotal',
} as const satisfies Record<Metric, string>

/** Series colors for dimensions that carry no color of their own (model /
 *  device / source); groups use their configured color. */
const PALETTE = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-4)']
const SOURCE_LABEL: Record<string, string> = {
	cli: 'Claude Code',
	desktop: 'Claude Desktop',
	pi: 'pi',
	jcode: 'jcode',
	pj: 'pj',
	agent: 'agent',
}

/** The period at a glance: 13 weeks of daily rhythm and four headline figures, then one row per
 *  series with its trend, share and change against the period before. Narrowing to certain
 *  groups/models/devices/sources goes through one palette, so an unfiltered
 *  dashboard shows no filter UI at all — active filters are the only thing that
 *  takes up room, one chip per dimension. */
export function UsageExplorer({ history }: { history: HistoryDTO }) {
	const t = useTranslations('dash.usage')
	const locale = useLocale()
	const [period, setPeriod] = useState<PeriodKey>('30d')
	const [from, setFrom] = useState('')
	const [to, setTo] = useState('')
	const [dim, setDim] = useState<Dim>('group')
	const [metric, setMetric] = useState<Metric>('billable')
	const [today] = useState(() => utcDay(new Date()))
	const [filters, setFilters] = useState<Record<Dim, string[]>>({
		device: [],
		group: [],
		model: [],
		source: [],
	})

	const groupName = new Map(history.groups.map(g => [g.id, g.name]))
	// Revoked machines still own their history, and a name gets reused when one is
	// re-enrolled, so the suffix is what tells the two entries apart.
	const deviceName = new Map(
		history.devices.map(d => [d.id, d.revoked ? t('revokedDevice', { name: d.name }) : d.name]),
	)
	const label = (d: Dim, key: string): string => {
		switch (d) {
			case 'group': {
				return key === 'ungrouped' ? t('ungrouped') : (groupName.get(key) ?? t('deletedGroup'))
			}
			case 'device': {
				return key === 'unknown' ? t('unknownDevice') : (deviceName.get(key) ?? t('deletedDevice'))
			}
			case 'model': {
				return modelLabel(key === 'unknown' ? null : key)
			}
			case 'source': {
				return SOURCE_LABEL[key] ?? key
			}
		}
	}

	// Every value each dimension takes across the WHOLE history, so the palette
	// keeps offering a value after you filtered it out.
	const dimValues: Record<Dim, string[]> = {
		device: [],
		group: [],
		model: [],
		source: [],
	}
	for (const d of DIMENSIONS) {
		dimValues[d] = [...new Set(history.rows.map(r => keyOf(r, d)))].toSorted((a, b) =>
			label(d, a).localeCompare(label(d, b)),
		)
	}
	// A dimension with a single value can't narrow anything, so it stays out of
	// the palette.
	const pickable = DIMENSIONS.filter(d => dimValues[d].length > 1)

	const setFilter = (d: Dim, next: string[]) =>
		// Picking every value is the same as picking none.
		setFilters(f => ({ ...f, [d]: next.length === dimValues[d].length ? [] : next }))
	const matchesFilters = (r: HistoryRow) =>
		DIMENSIONS.every(d => filters[d].length === 0 || filters[d].includes(keyOf(r, d)))
	const filtered = history.rows.filter(matchesFilters)

	// The heatmap keeps a fixed 13 weeks whatever the period, so the rhythm reads the same every visit.
	const perDay = new Map<string, number>()
	for (const r of filtered) {
		perDay.set(r.day, (perDay.get(r.day) ?? 0) + metricValue(r, metric))
	}
	const heatmapDays = bucketKeys(daysAgo(HEATMAP_DAYS - 1), today, false).map(date => ({
		date,
		value: perDay.get(date) ?? 0,
	}))

	const [lo, hi] = periodBounds(period, from, to)
	const raw = usageView(filtered, { dim, hi, lo, metric, today })
	const view = raw && {
		...raw,
		series: raw.series.map(s => ({
			...s,
			label: label(dim, s.key),
			// Palette index comes from the stable dimension order, so a series
			// keeps its color when you change the metric or period.
			color:
				dim === 'group'
					? (history.groups.find(g => g.id === s.key)?.color ?? 'var(--series-1)')
					: PALETTE[Math.max(0, dimValues[dim].indexOf(s.key)) % PALETTE.length],
		})),
	}
	const shareTitle = t('shareBy', { dim: t(DIM_KEY[dim]).toLowerCase() })

	return (
		<div className='flex flex-col gap-4'>
			{/* One toolbar for the page: what period and figure on top, which rows count below. */}
			<div className={PANEL}>
				<div className='flex flex-wrap items-end gap-x-3 gap-y-2 px-5 py-3'>
					<div className='max-w-full overflow-x-auto [&_label]:sr-only'>
						<SegmentedControlRoot
							label={t('period')}
							value={period}
							onValueChange={next => setPeriod(next as (typeof PERIODS)[number])}
							options={PERIODS.map(p => ({
								ariaLabel: t(PERIOD_KEY[p]),
								// The rolling windows read fine as "30d"; the rest keep their words.
								label: p === '7d' || p === '30d' || p === '90d' ? p : t(PERIOD_KEY[p]),
								value: p,
							}))}
						>
							<SegmentedControlList />
						</SegmentedControlRoot>
					</div>
					{period === 'custom' && (
						<>
							<Input
								label={t('from')}
								type='date'
								value={from}
								onChange={e => setFrom(e.target.value)}
								className='w-40'
							/>
							<Input
								label={t('to')}
								type='date'
								value={to}
								onChange={e => setTo(e.target.value)}
								className='w-40'
							/>
						</>
					)}
					<div className='ml-auto flex flex-wrap items-center gap-2 [&_label]:sr-only'>
						<SelectRoot
							label={t('metric')}
							value={metric}
							onValueChange={next => setMetric(next as Metric)}
							options={METRICS.map(m => ({ label: t(METRIC_KEY[m]), value: m }))}
						>
							<SelectLabel />
							<SelectControl>
								<SelectTrigger />
								<SelectPopup />
							</SelectControl>
							<SelectDescription />
						</SelectRoot>
						<SelectRoot
							label={t('splitBy')}
							value={dim}
							onValueChange={next => setDim(next as Dim)}
							options={DIMENSIONS.map(d => ({
								label: t('splitByDim', { dim: t(DIM_KEY[d]).toLowerCase() }),
								value: d,
							}))}
						>
							<SelectLabel />
							<SelectControl>
								<SelectTrigger />
								<SelectPopup />
							</SelectControl>
							<SelectDescription />
						</SelectRoot>
					</div>
				</div>
				{pickable.length > 0 && (
					<div className='grid gap-3 border-t border-border px-5 py-4 sm:grid-cols-2 xl:grid-cols-4'>
						{pickable.map(d => (
							<MultiSelectRoot
								key={d}
								label={t(DIM_KEY[d])}
								placeholder={t('allValues')}
								value={filters[d]}
								onValueChange={next => setFilter(d, next)}
								options={dimValues[d].map(key => ({ label: label(d, key), value: key }))}
							>
								<MultiSelectLabel />
								<MultiSelectControl>
									<MultiSelectTrigger />
									<MultiSelectClear />
									<MultiSelectList />
								</MultiSelectControl>
							</MultiSelectRoot>
						))}
					</div>
				)}
			</div>

			{view && <UsageTrend view={view} metric={metric} metricLabel={t(METRIC_KEY[metric])} title={t('title')} />}

			<div className='grid gap-4 lg:grid-cols-[auto_minmax(0,1fr)]'>
				<div className={cn(PANEL, 'p-5')}>
					<h2 className='mb-4 text-base font-medium'>{t('heatmapTitle')}</h2>
					<ActivityHeatmap
						days={heatmapDays}
						label={t('heatmapLabel', { metric: t(METRIC_KEY[metric]) })}
						formatValue={v => formatMetric(v, metric)}
						lessLabel={t('less')}
						moreLabel={t('more')}
						locale={locale}
					/>
				</div>
				{view && (
					<div className={cn(PANEL, 'p-5')}>
						<SplitBarRoot
							// Remount per split, so a legend toggle does not hide a key the next dimension reuses.
							key={dim}
							title={shareTitle}
							segments={view.series.map(s => ({
								color: s.color,
								id: s.key,
								label: s.label,
								value: s.metric,
							}))}
							format={
								metric === 'cost'
									? { currency: 'USD', style: 'currency' }
									: { maximumFractionDigits: 1, notation: 'compact' }
							}
							locale={locale}
							totalLabel={t('shareTotal')}
						>
							<SplitBarHeader />
							<SplitBarTrack />
							<SplitBarLabels />
							<SplitBarLegend />
						</SplitBarRoot>
					</div>
				)}
			</div>

			{view ? (
				<section className={cn(PANEL, 'overflow-x-auto')}>
					<table className='w-full border-collapse text-sm tabular-nums'>
						<caption className='sr-only'>{t('splitByDim', { dim: t(DIM_KEY[dim]).toLowerCase() })}</caption>
						<thead className='text-xs text-secondary'>
							<tr className='border-b border-border'>
								<th scope='col' className='px-5 py-3 text-left font-normal'>
									{t(DIM_KEY[dim])}
								</th>
								<th scope='col' className='px-3 py-3 text-left font-normal max-sm:hidden'>
									{view.monthly ? t('trendMonthly') : t('trendDaily')}
								</th>
								<th scope='col' className='px-3 py-3 text-right font-normal'>
									{t(METRIC_KEY[metric])}
								</th>
								<th scope='col' className='px-3 py-3 text-right font-normal last:pr-5'>
									{t('share')}
								</th>
								{view.comparable && (
									<th
										scope='col'
										className='px-3 py-3 text-right font-normal last:pr-5 max-sm:hidden'
									>
										{t('vsPrevious')}
									</th>
								)}
								{metric !== 'cost' && (
									<th scope='col' className='py-3 pr-5 pl-3 text-right font-normal max-md:hidden'>
										{t('cost')}
									</th>
								)}
							</tr>
						</thead>
						<tbody>
							{view.series.map(s => (
								<tr key={s.key} className='border-b border-border-subtle last:border-b-0'>
									<th
										scope='row'
										className='max-w-48 truncate px-5 py-3 text-left font-medium before:mr-2 before:inline-block before:size-2 before:rounded-full before:bg-(--dot)'
										style={{ '--dot': s.color } as CSSProperties}
									>
										{s.label}
									</th>
									<td
										className='px-3 py-3 max-sm:hidden'
										style={{ '--accent': s.color, '--accent-strong': s.color } as CSSProperties}
									>
										<SparklineRoot
											data={s.trend}
											label={s.label}
											width={180}
											height={22}
											interactive={false}
											className='w-45'
										>
											<SparklinePlot />
										</SparklineRoot>
									</td>
									<td className='px-3 py-3 text-right font-medium'>
										{formatMetric(s.metric, metric)}
									</td>
									<td className='px-3 py-3 text-right text-secondary last:pr-5'>
										{formatPct(view.sum.metric > 0 ? (s.metric / view.sum.metric) * 100 : 0)}
									</td>
									{view.comparable && (
										<td className='px-3 py-3 text-right last:pr-5 max-sm:hidden'>
											<Change now={s.metric} before={s.previous} />
										</td>
									)}
									{metric !== 'cost' && (
										<td className='py-3 pr-5 pl-3 text-right text-secondary max-md:hidden'>
											{formatUsd(s.cost)}
										</td>
									)}
								</tr>
							))}
						</tbody>
					</table>
				</section>
			) : (
				<EmptyStateRoot>
					<EmptyStateBody>
						<EmptyStateTitle>{t('emptyTitle')}</EmptyStateTitle>
						<EmptyStateDescription>{t('emptyDescription')}</EmptyStateDescription>
					</EmptyStateBody>
				</EmptyStateRoot>
			)}
		</div>
	)
}
