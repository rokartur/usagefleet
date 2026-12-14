import type { ComponentProps, ReactNode } from 'react'
import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react'
import { AccordionList, AccordionRoot } from '@rokartur/ui/accordion'
import { AnimatedCounter } from '@rokartur/ui/animated-counter'
import { Badge } from '@rokartur/ui/badge'
import { SearchField } from '@rokartur/ui/search-field'
import { SegmentedControlList, SegmentedControlRoot } from '@rokartur/ui/segmented-control'
import { TooltipContent, TooltipRoot, TooltipTrigger } from '@rokartur/ui/tooltip'
import { IconCheck, IconEyeOff } from '@tabler/icons-react'
import { Link } from '@tanstack/react-router'
import type { DashboardDTO, LiveGroupUsage } from '@usagefleet/server'
import {
	formatPct,
	formatPctNumber,
	formatRelative,
	formatTokens,
	formatUsd,
	roundTenth,
} from '@usagefleet/shared/format'
import { TOKEN_PLACEHOLDER } from '@usagefleet/shared/install-command'
import type { ModelUsage, TokenTotals } from '@usagefleet/shared/usage'
import { billableTokens, LIMITS_STALE_MS } from '@usagefleet/shared/usage'
import { cn } from 'cn'
import { useLocale, useTranslations } from 'use-intl'
import { ConfirmAction } from '@/components/ConfirmAction'
import { InstallCommand } from '@/components/InstallCommand'
import { RelativeTime } from '@/components/RelativeTime'
import { clockLabel, ResetCountdown } from '@/components/ResetCountdown'
import type { UsageMeterSegment } from '@/components/usage-meter'
import { UsageMeter } from '@/components/usage-meter'
import { overrun, SLICE_TRACK_MAX, UsageBar, WatchOnlyMark } from '@/components/usage-ui'
import { WindowChart } from '@/components/WindowChart'
import { useMounted } from '@/hooks/use-mounted'
import { hideClaudeAccount } from '@/lib/actions'
import { buttonClassName } from '@/lib/link-button'
import { stackPool } from '@/lib/stack-pool'
import type { StackedDashboard } from '@/lib/stack-pool'

const POLL_MS = 5000
const NO_POOL: Parameters<typeof stackPool>[1] = []
const FIVE_H_MS = 5 * 60 * 60 * 1000
const SEVEN_D_MS = 7 * 24 * 60 * 60 * 1000
// A turn waiting on a long tool call writes no usage for minutes; the collector itself sends every 15 s.
const IN_USE_MS = 5 * 60 * 1000
const DEVICE_ROWS = 6
const GROUP_SEARCH_FROM = 6
/** Each of the overview's panels: Arc's surface, tighter than a Section. */
const TILE = 'min-w-0 rounded-(--radius-surface) border bg-surface p-4'

/** Colored dot used for a group's identity across cards and tables. */
export function GroupDot({ color }: { color: string }) {
	return <span className='size-2 shrink-0 rounded-full' style={{ backgroundColor: color }} aria-hidden />
}

const groupKey = (groupId: string | null) => groupId ?? 'ungrouped'

/** An account's identity across polls: the unidentified bucket has no id. */
export const accountKey = (dash: DashboardDTO) => dash.accountId ?? 'unidentified'

/** A group with usage here but none of its devices on this account any more: it
 *  switched Claude accounts. Watch-only groups never hold a slice, so they don't count. */
const movedAway = (g: LiveGroupUsage) => !g.watchOnly && g.devices.length === 0

/** Whose subscription this card reports on. An account the collector could not
 *  name (API-key login, or a collector too old to report one) is the bucket
 *  every unidentified device falls into. */
function useAccountName(): (dash: DashboardDTO) => string {
	const t = useTranslations('dash.overview')
	return dash => dash.accountLabel ?? t('unidentifiedAccount')
}

/** "live · subscription · updated 40s ago" for one account. A dead poll is a
 *  fleet-wide fact, the report age is per account: one machine can stop
 *  reporting while the other keeps going. `now` is 0 until the tab mounts, and
 *  everything clock-derived stays out of the markup until then: the server's
 *  wall clock is not the viewer's, so an age rendered during SSR can hydrate
 *  into different text. */
function StatusLine({ dash, now, pollDown }: { dash: DashboardDTO; now: number; pollDown: boolean }) {
	const t = useTranslations('dash.overview')
	const locale = useLocale()
	const reportAge = now && dash.reportedAt ? now - Date.parse(dash.reportedAt) : 0
	const stale = pollDown || reportAge > LIMITS_STALE_MS
	const label = pollDown ? t('reconnecting') : stale ? t('collectorOffline') : t('live')
	const source = dash.source === 'sub' ? t('sourceSub') : dash.source === 'api' ? t('sourceApi') : t('sourceNone')
	return (
		<p className='flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-secondary'>
			<Badge tone={stale ? 'warning' : 'success'} size='sm'>
				{label}
			</Badge>
			<span>
				{source}
				{now && dash.reportedAt ? t('updated', { age: formatRelative(dash.reportedAt, locale) }) : ''}
			</span>
		</p>
	)
}

/** What the dashboard needs to tell a fresh account which step it is on.
 *  `reportedEver` is any authenticated collector call (see devices.lastSeenAt),
 *  which separates "installer never ran" from "runs, but found no Claude
 *  login" — the two failures that look identical from an empty dashboard. */
export interface SetupState {
	deviceName: string | null
	reportedEver: boolean
}

function Step({
	n,
	title,
	state,
	stateLabel,
	children,
}: {
	n: number
	title: string
	state: 'done' | 'now' | 'waiting'
	stateLabel: string
	children?: React.ReactNode
}) {
	return (
		<li className='flex gap-4 border-t py-4'>
			<span
				className={cn(
					'mt-0.5 w-4 shrink-0 text-sm tabular-nums',
					state === 'now' ? 'text-foreground' : 'text-secondary',
				)}
				aria-hidden
			>
				{state === 'done' ? <IconCheck className='size-4 text-success' /> : n}
			</span>
			<div className='flex min-w-0 flex-1 flex-col gap-3'>
				<p className={cn('text-sm', state === 'waiting' && 'text-secondary')}>{title}</p>
				{children}
			</div>
			<span className='shrink-0 text-sm text-secondary'>{stateLabel}</span>
		</li>
	)
}

/** The whole dashboard until the first report lands: which of the three setup
 *  steps you are on, and the exact command for the one you're on. */
function SetupRail({ setup }: { setup: SetupState | null }) {
	const t = useTranslations('dash.overview')
	const device = setup?.deviceName
	const machine = device ?? t('thatMachine')
	const reported = setup?.reportedEver ?? false
	const stepState = reported ? 'done' : device ? 'now' : 'waiting'

	return (
		<section>
			<h2 className='text-sm font-medium'>{t('setupTitle')}</h2>
			<p className='mt-1 text-sm text-secondary'>{t('setupDescription')}</p>
			<ol className='mt-5 [&>li:last-child]:border-b'>
				<Step
					n={1}
					title={device ? t('deviceAdded', { name: device }) : t('setupStepAddDevice')}
					state={device ? 'done' : 'now'}
					stateLabel={t(device ? 'done' : 'now')}
				>
					{!device && (
						<div className='flex flex-col gap-2'>
							<Link to='/devices' className={buttonClassName({ className: 'w-fit' })}>
								{t('addDevice')}
							</Link>
							<p className='text-xs text-secondary'>{t('setupDeviceHint')}</p>
						</div>
					)}
				</Step>

				<Step n={2} title={t('installerStep', { machine })} state={stepState} stateLabel={t(stepState)}>
					{device && !reported && (
						<div className='flex flex-col gap-2'>
							<InstallCommand token={TOKEN_PLACEHOLDER} />
							<p className='text-xs text-secondary'>
								{t.rich('installerHint', {
									devices: chunks => (
										<Link to='/devices' className='underline underline-offset-2'>
											{chunks}
										</Link>
									),
									machine,
								})}
							</p>
						</div>
					)}
				</Step>

				<Step
					n={3}
					title={t('setupStepReport')}
					state={reported ? 'now' : 'waiting'}
					stateLabel={t(reported ? 'now' : 'waiting')}
				>
					<p className='text-xs text-secondary'>
						{reported
							? t.rich('reportPending', {
									cmd: chunks => <code className='font-mono'>{chunks}</code>,
									machine,
								})
							: t('reportWaiting')}
					</p>
				</Step>
			</ol>
		</section>
	)
}

/** The top section for one Anthropic account at a time, a provider's pooled accounts
 *  stacked into one: its limit windows cut into the groups' contributions, spend, and
 *  the groups against their slices. With several accounts a switcher picks which. Polls the whole set at once:
 *  /api/dashboard answers for all of them.
 *  `poll: false` renders `initial` as the route loader last returned it — the
 *  admin's per-user view, where /api/dashboard would answer with the viewer's
 *  own accounts, not these. */
export function LiveDashboard({
	initial,
	setup,
	poll = true,
	pool = NO_POOL,
}: {
	initial: DashboardDTO[]
	setup: SetupState | null
	poll?: boolean
	pool?: Parameters<typeof stackPool>[1]
}) {
	const t = useTranslations('dash.overview')
	const tUsage = useTranslations('dash.usage')
	/** Key of the account shown (see {@link accountKey}), null for the first. */
	const [selected, setSelected] = useState<string | null>(null)
	const [polled, setPolled] = useState<DashboardDTO[]>(initial)
	const dashes = stackPool(poll ? polled : initial, pool)
	const [lastOk, setLastOk] = useState(() => Date.now())
	// `now` advances once a second (below) so the staleness check stays a pure
	// read of state during render, and reads 0 until the client owns the tree: the
	// server's clock is not the viewer's, so an age rendered into the SSR markup
	// hydrates into different text. 0 reads as "fresh", which a page that just
	// rendered is.
	const [clock, setClock] = useState(() => Date.now())
	const now = useMounted() ? clock : 0
	// Serialises polling: /api/dashboard scans the whole window, so a server
	// slower than POLL_MS would otherwise stack a new request every tick and add
	// load to something already struggling. One outstanding request at a time also
	// means responses can never land out of order.
	const inFlightRef = useRef(false)

	const refresh = useCallback(async () => {
		if (inFlightRef.current) {
			return
		}
		inFlightRef.current = true
		try {
			// The in-flight guard serialises polls, so a request that never settles
			// would park every later tick for the life of the tab. The deadline is what
			// ends one. Unmount does not abort in flight: clearing the interval already
			// stops new polls, and one discarded response costs less than composing
			// signals with AbortSignal.any, which needs a newer browser than anything
			// else this app relies on.
			const res = await fetch('/api/dashboard', {
				cache: 'no-store',
				signal: AbortSignal.timeout(POLL_MS * 3),
			})
			if (res.status === 401) {
				window.location.href = '/login'
				return
			}
			if (res.ok) {
				// One payload per Anthropic account. An empty array would mean the
				// account list is still being built server-side; keep what we have.
				const all = (await res.json()) as DashboardDTO[]
				if (all.length > 0) {
					setPolled(all)
					setLastOk(Date.now())
				}
			}
		} catch {
			/* transient network/abort — keep last good data; staleness shows below */
		} finally {
			inFlightRef.current = false
		}
	}, [])

	useEffect(() => {
		const ticker = setInterval(() => setClock(Date.now()), 1000)
		if (!poll) {
			return () => clearInterval(ticker)
		}
		// A background tab would cost the server a full dashboard query every 5s for nobody.
		const id = setInterval(() => {
			if (document.visibilityState === 'visible') {
				refresh()
			}
		}, POLL_MS)
		const onVisible = () => {
			if (document.visibilityState === 'visible') {
				// No polls ran while hidden, so count "reconnecting" from now, not from the last one.
				setLastOk(Date.now())
				refresh()
			}
		}
		document.addEventListener('visibilitychange', onVisible)
		return () => {
			clearInterval(id)
			clearInterval(ticker)
			document.removeEventListener('visibilitychange', onVisible)
		}
	}, [refresh, poll])

	const pollDown = poll && now - lastOk > 3 * POLL_MS
	const dash = dashes.find(d => accountKey(d) === selected) ?? dashes[0]
	const locale = useLocale()

	if (!dash?.connected) {
		return <SetupRail setup={setup} />
	}

	const projection = now > 0 ? dash.sessionProjection : null
	const nextLabel = projection?.next ? `${projection.next.pct}% ${clockLabel(projection.next.at, locale)}` : undefined
	const fullLabel = projection?.fullAt
		? t('fullMark', { clock: clockLabel(projection.fullAt, locale) ?? '' })
		: undefined

	return (
		<div className='flex flex-col gap-4'>
			<StatusLine dash={dash} now={now} pollDown={pollDown} />
			{dashes.length > 1 && (
				<div className={TILE}>
					<AccountSwitcher dashes={dashes} selected={accountKey(dash)} onSelect={setSelected} now={now} />
				</div>
			)}
			<div className='grid grid-cols-[repeat(auto-fit,minmax(16rem,1fr))] gap-4'>
				{dash.hasFiveHour && (
					<Meter
						label={t('fiveHourSession')}
						pct={dash.fiveHourPct}
						limit={dash.limit}
						projected={dash.sessionProjection?.pct}
						mark={projection ? sessionMark(projection, nextLabel, fullLabel) : undefined}
						resets={<ResetCountdown resetsAt={dash.fiveHourResetsAt} projection={dash.sessionProjection} />}
						segments={dash.groups.map(g => ({
							color: g.color,
							id: groupKey(g.groupId),
							label: g.name,
							value: g.sessionAccountPct,
						}))}
					/>
				)}
				<Meter
					label={tUsage('weekly')}
					pct={dash.sevenDayPct}
					limit={dash.limit}
					resets={<ResetCountdown resetsAt={dash.sevenDayResetsAt} />}
					segments={dash.groups.map(g => ({
						color: g.color,
						id: groupKey(g.groupId),
						label: g.name,
						value: g.weeklyAccountPct,
					}))}
				/>
				{dash.modelLimits.map(limit => (
					<Meter
						key={limit.model}
						label={limit.label}
						pct={limit.pct}
						limit={limit.limit}
						resets={<ResetCountdown resetsAt={limit.resetsAt} />}
						segments={limit.groups.map(g => ({
							color: g.color,
							id: groupKey(g.groupId),
							label: g.name,
							value: g.accountPct,
						}))}
					/>
				))}
				<Spend dash={dash} />
			</div>
			<div className='grid gap-4 xl:grid-cols-3'>
				{/* A pool of several accounts has no single window to draw. */}
				{dash.limit <= 100 && (
					<WindowCard dash={dash} now={now} nextLabel={nextLabel} className='xl:col-span-2' />
				)}
				<DeviceList dash={dash} now={now} />
			</div>
			<OutsideCallout dash={dash} now={now} />
			<GroupList dash={dash} dashes={dashes} now={now} />
		</div>
	)
}

/** One limit window drawn whole: the session with its forecast, or the week. */
function WindowCard({
	dash,
	now,
	nextLabel,
	className,
}: {
	dash: DashboardDTO
	now: number
	nextLabel: string | undefined
	className: string
}) {
	const t = useTranslations('dash.overview')
	const [picked, setPicked] = useState<'session' | 'week'>('session')
	const session = dash.hasFiveHour && picked === 'session'
	const resetsAt = session ? dash.fiveHourResetsAt : dash.sevenDayResetsAt
	const end = resetsAt ? Date.parse(resetsAt) : 0
	return (
		<section className={cn(TILE, 'flex flex-col gap-3', className)}>
			<div className='flex flex-wrap items-center justify-between gap-2'>
				<h2 className='text-sm font-medium'>{session ? t('fiveHourSession') : t('weekChart')}</h2>
				{dash.hasFiveHour && (
					<SegmentedControlRoot
						label={t('chartWindow')}
						value={picked}
						onValueChange={next => setPicked(next as 'session' | 'week')}
						options={[
							{ label: t('fiveHour'), value: 'session' },
							{ label: t('weekChart'), value: 'week' },
						]}
					>
						<SegmentedControlList />
					</SegmentedControlRoot>
				)}
			</div>
			{/* Drawn only once the client owns the tree: where "now" sits on the axis is the viewer's clock. */}
			{now > 0 && end > 0 ? (
				<WindowChart
					points={session ? dash.fiveHourPoints : dash.sevenDayPoints}
					pct={session ? dash.fiveHourPct : dash.sevenDayPct}
					start={end - (session ? FIVE_H_MS : SEVEN_D_MS)}
					end={end}
					now={now}
					projection={session ? dash.sessionProjection : null}
					nextLabel={session ? nextLabel : undefined}
				/>
			) : (
				<p className='text-sm text-secondary'>{t('noWindow')}</p>
			)}
		</section>
	)
}

/** The account's machines, the one that metered last on top, so the panel says who is spending now. */
function DeviceList({ dash, now }: { dash: DashboardDTO; now: number }) {
	const t = useTranslations('dash.overview')
	const headingId = useId()
	const devices = dash.groups
		.flatMap(g => g.devices.map(d => ({ ...d, group: g })))
		.toSorted((a, b) => (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? ''))
	const inUse = (lastUsedAt: string | null) =>
		now > 0 && lastUsedAt !== null && now - Date.parse(lastUsedAt) < IN_USE_MS
	const active = devices.filter(d => inUse(d.lastUsedAt)).length
	return (
		<section aria-labelledby={headingId} className={cn(TILE, 'flex flex-col gap-3')}>
			<div className='flex items-baseline justify-between gap-2'>
				<h2 id={headingId} className='text-sm font-medium'>
					{t('devices')}
				</h2>
				<span className='text-xs text-secondary'>{t('inUseCount', { active, count: devices.length })}</span>
			</div>
			<ul className='flex flex-col text-sm'>
				{devices.slice(0, DEVICE_ROWS).map(d => (
					<li
						key={d.id}
						className='flex items-center gap-2 border-t border-(--border-subtle) py-2 first:border-0'
					>
						<span
							title={inUse(d.lastUsedAt) ? t('inUseNow') : undefined}
							className={cn(
								'size-2 shrink-0 rounded-full',
								inUse(d.lastUsedAt) ? 'bg-success' : 'bg-(--surface-muted)',
							)}
						/>
						<span className='min-w-0 flex-1 truncate'>{d.name}</span>
						<span className='flex min-w-0 items-center gap-1.5 text-xs text-secondary'>
							<GroupDot color={d.group.color} />
							<span className='max-w-28 truncate'>{d.group.name}</span>
						</span>
						<span className='shrink-0 text-right text-xs whitespace-nowrap text-secondary'>
							<RelativeTime date={d.lastUsedAt === null ? null : new Date(d.lastUsedAt)} />
						</span>
					</li>
				))}
			</ul>
			<Link
				to='/fleet'
				className='text-xs text-secondary underline-offset-2 hover:text-foreground hover:underline'
			>
				{devices.length > DEVICE_ROWS
					? t('devicesMore', { count: devices.length - DEVICE_ROWS })
					: t('devicesAll')}
			</Link>
		</section>
	)
}
/** What the meters' grey share was and where to look for it: Anthropic's own
 *  weekly split by surface, and the collectors on this account that went quiet.
 *  Quiet needs the viewer's clock, so that row waits for mount (`now` is 0 before). */
function OutsideCallout({ dash, now }: { dash: DashboardDTO; now: number }) {
	const t = useTranslations('dash.usage')
	const session = dash.hasFiveHour ? dash.fiveHourPct - dash.groups.reduce((s, g) => s + g.sessionAccountPct, 0) : 0
	const week = dash.sevenDayPct - dash.groups.reduce((s, g) => s + g.weeklyAccountPct, 0)
	if (roundTenth(session) <= 0 && roundTenth(week) <= 0) {
		return null
	}
	const quiet = dash.groups
		.flatMap(g => g.devices)
		.filter(d => now > 0 && (d.lastSeenAt === null || now - Date.parse(d.lastSeenAt) > LIMITS_STALE_MS))
		.toSorted((a, b) => (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''))
	const points = (n: number) => formatPctNumber(Math.max(0, n))
	return (
		<section className='grid min-w-0 grid-cols-1 items-center gap-x-4 gap-y-2.5 rounded-[16px] border px-5 py-4 text-xs sm:grid-cols-[10rem_minmax(0,1fr)]'>
			<h3 className='col-span-full flex items-center gap-2 text-sm font-normal' title={t('outsideHint')}>
				<span aria-hidden className='size-2 rounded-[2px] bg-(--text-muted)' />
				{dash.hasFiveHour
					? t('outsideTitle', { session: points(session), week: points(week) })
					: t('outsideTitleWeek', { week: points(week) })}
			</h3>
			{dash.weeklySurfaces.length > 0 && (
				<>
					<span className='text-secondary'>{t('outsideSurfaces')}</span>
					<ul className='flex flex-wrap gap-1.5'>
						{dash.weeklySurfaces.map(s => (
							<li key={s.key}>
								<Badge size='sm'>
									{s.label} {formatPct(s.pct)}
								</Badge>
							</li>
						))}
					</ul>
				</>
			)}
			{quiet.length > 0 && (
				<>
					<span className='text-secondary'>{t('outsideQuiet')}</span>
					<ul className='flex flex-wrap gap-1.5'>
						{quiet.map(d => (
							<li key={d.id}>
								<Badge size='sm'>
									{d.name} · <RelativeTime date={d.lastSeenAt} />
								</Badge>
							</li>
						))}
					</ul>
				</>
			)}
		</section>
	)
}

/** The pill under the session bar: the moment the limit runs out if it comes
 *  before the reset, otherwise the next full ten on the way. */
function sessionMark(
	projection: NonNullable<DashboardDTO['sessionProjection']>,
	nextLabel: string | undefined,
	fullLabel: string | undefined,
) {
	if (fullLabel) {
		return { label: fullLabel, over: true, value: 100 }
	}
	if (projection.next && nextLabel) {
		return { label: nextLabel, value: projection.next.pct }
	}
}

function AccountSwitcher({
	dashes,
	selected,
	onSelect,
	now,
}: {
	dashes: StackedDashboard[]
	selected: string
	onSelect: (key: string) => void
	now: number
}) {
	const t = useTranslations('dash.overview')
	const tUsage = useTranslations('dash.usage')
	const accountName = useAccountName()
	const anyFiveHour = dashes.some(d => d.hasFiveHour)
	return (
		<div className='overflow-x-auto'>
			<table className='w-full min-w-[36rem] text-sm tabular-nums'>
				<thead>
					<tr className='border-b border-border text-left text-xs text-secondary'>
						<th className='px-3 pb-2 font-medium'>{t('accountSwitcher')}</th>
						{anyFiveHour && <th className='px-3 pb-2 font-medium'>{t('fiveHourSession')}</th>}
						<th className='px-3 pb-2 font-medium'>{tUsage('weekly')}</th>
						<th className='px-3 pb-2 text-right font-medium'>{t('devices')}</th>
					</tr>
				</thead>
				<tbody>
					{dashes.map(d => {
						const key = accountKey(d)
						const on = key === selected
						const stale =
							now > 0 && d.reportedAt !== null && now - Date.parse(d.reportedAt) > LIMITS_STALE_MS
						const moved = d.groups.filter(movedAway).length
						const devices = d.groups.reduce((sum, g) => sum + g.devices.length, 0)
						return (
							<tr
								key={key}
								className={cn(
									'relative border-b border-(--border-subtle) align-top last:border-0 hover:bg-surface-muted/60',
									on && 'bg-surface-muted shadow-[inset_3px_0_0_var(--accent)]',
								)}
							>
								<td className='px-3 py-3'>
									{/* The stretched button makes the whole row the switcher, keyboard included. */}
									<button
										type='button'
										aria-pressed={on}
										onClick={() => onSelect(key)}
										className='text-left font-medium after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-accent-strong'
									>
										{accountName(d)}
									</button>
									<span className='ml-2 inline-flex items-center gap-2 text-xs text-secondary'>
										{moved > 0 && <span>{t('movedBadge', { count: moved })}</span>}
										{stale && <span className='size-1.5 rounded-full bg-warning' aria-hidden />}
									</span>
								</td>
								{anyFiveHour && (
									<td className='px-3 py-3'>
										{d.hasFiveHour && (
											<AccountWindow
												pct={d.fiveHourPct}
												limit={d.limit}
												resetsAt={d.fiveHourResetsAt}
											/>
										)}
									</td>
								)}
								<td className='px-3 py-3'>
									<AccountWindow pct={d.sevenDayPct} limit={d.limit} resetsAt={d.sevenDayResetsAt} />
								</td>
								<td className='px-3 py-3 text-right text-secondary'>
									{devices === 0 && d.accountId !== null && d.limit === 100 ? (
										// Above the stretched row button, so the click opens the dialog, not the switch.
										<span className='relative z-10 inline-flex items-center gap-2'>
											{devices}
											<ConfirmAction
												action={hideClaudeAccount}
												id={d.accountId}
												title={t('hideAccountTitle', { name: accountName(d) })}
												description={t('hideAccountDescription')}
												confirmLabel={t('hideAccount')}
												successMessage={t('hiddenAccount', { name: accountName(d) })}
											>
												<IconEyeOff aria-hidden />
												<span className='sr-only'>{t('hideAccount')}</span>
											</ConfirmAction>
										</span>
									) : (
										devices
									)}
								</td>
							</tr>
						)
					})}
				</tbody>
			</table>
		</div>
	)
}

function AccountWindow({ pct, limit, resetsAt }: { pct: number; limit: number; resetsAt: string | null }) {
	const ofLimit = (pct / limit) * 100
	return (
		<div className='grid max-w-72 grid-cols-[3.5rem_1fr] items-center gap-x-3 gap-y-1'>
			<span className={cn('text-right text-base font-medium', overrun(ofLimit))}>{formatPct(pct)}</span>
			<UsageBar pct={ofLimit} />
			<div className='col-start-2 text-xs text-secondary'>
				<ResetCountdown resetsAt={resetsAt} />
			</div>
		</div>
	)
}

/** One limit window: Anthropic's figure, cut into the groups' contributions.
 *  What they leave of it no collector's events explain: usage from outside the
 *  fleet (claude.ai, phone, a machine without the collector). */
export function Meter({
	label,
	pct,
	projected,
	mark,
	resets,
	segments,
	limit = 100,
}: {
	label: string
	pct: number
	projected?: number
	mark?: ComponentProps<typeof UsageMeter>['mark']
	resets: ReactNode
	segments: UsageMeterSegment[]
	/** In percent: a pool of two accounts holds 200. */
	limit?: number
}) {
	const t = useTranslations('dash.usage')
	const tMeter = useTranslations('dash.usage.meter')
	const locale = useLocale()
	const outside = pct - segments.reduce((sum, s) => sum + s.value, 0)
	// The meter's headline is the segments' sum, which must stay Anthropic's
	// number: any outside share that survives rounding to a tenth is drawn.
	const bars =
		roundTenth(outside) > 0
			? [...segments, { color: 'var(--text-muted)', id: 'outside', label: t('outside'), value: outside }]
			: segments
	return (
		<div className={cn(TILE, 'flex flex-col gap-3')}>
			<UsageMeter
				label={label}
				segments={bars}
				limit={limit}
				projected={projected}
				mark={mark}
				unit='%'
				locale={locale}
				legend={false}
				messages={{
					almostFull: tMeter('almostFull'),
					byCategory: label => tMeter('byCategory', { label }),
					caption: () => tMeter('caption'),
					free: tMeter('free'),
					freeAmount: amount => tMeter('freeAmount', { amount }),
					freeCaption: tMeter('freeCaption'),
					over: tMeter('over'),
					overAmount: amount => tMeter('overAmount', { amount }),
					overCaption: tMeter('overCaption'),
					segmentCaption: label => tMeter('segmentCaption', { label }),
					usedOf: used => tMeter('usedOf', { used }),
				}}
			/>
			<div className='text-xs text-secondary'>{resets}</div>
		</div>
	)
}

/** The groups with usage on this account, one row each against its slice, one
 *  column per limit window. Which machines are on the account and what they ran folds away below. */
function GroupList({ dash, dashes, now }: { dash: StackedDashboard; dashes: DashboardDTO[]; now: number }) {
	// Where a group that left this account went: the one its devices are on now.
	const accountName = useAccountName()
	const movedTo = (g: LiveGroupUsage) => {
		const other = dashes.find(
			d => d !== dash && d.groups.some(x => x.groupId === g.groupId && x.devices.length > 0),
		)
		return other ? accountName(other) : null
	}
	const t = useTranslations('dash.overview')
	const headingId = useId()
	const [query, setQuery] = useState('')
	const needle = query.trim().toLowerCase()
	const shown = needle ? dash.groups.filter(g => g.name.toLowerCase().includes(needle)) : dash.groups
	const windows = [
		...(dash.hasFiveHour
			? [
					{
						key: '5h',
						label: '5h',
						pct: (g: LiveGroupUsage) => g.sessionBudgetPct,
						watchPct: (watchPctOf(dash.groups, g => g.sessionAccountPct) * 100) / dash.limit,
						cost: (g: LiveGroupUsage) => ({ limit: g.sessionCostLimitUsd, spent: g.sessionCostUsd }),
					},
				]
			: []),
		{
			key: 'week',
			label: t('week'),
			pct: (g: LiveGroupUsage) => g.weeklyBudgetPct,
			watchPct: (watchPctOf(dash.groups, g => g.weeklyAccountPct) * 100) / dash.limit,
			cost: (g: LiveGroupUsage) => ({ limit: g.weeklyCostLimitUsd, spent: g.weeklyCostUsd }),
		},
		...dash.modelLimits.map(limit => ({
			key: limit.model,
			label: limit.label,
			// Absent from the split means no events of this model in its window.
			pct: (g: LiveGroupUsage) => limit.groups.find(x => x.groupId === g.groupId)?.budgetPct ?? 0,
			watchPct: (watchPctOf(limit.groups, g => g.accountPct) * 100) / limit.limit,
			cost: undefined,
		})),
	]
	return (
		<section aria-labelledby={headingId} className={cn(TILE, 'flex flex-col gap-3')}>
			<div className='flex flex-wrap items-center justify-between gap-2'>
				<h2 id={headingId} className='text-sm font-medium'>
					<abbr title={t('sliceHint')} className='no-underline'>
						{t('groups')}
					</abbr>{' '}
					<span className='font-normal text-secondary tabular-nums'>{dash.groups.length}</span>
				</h2>
				{/* A handful of rows reads at a glance; the field earns its room once the table scrolls. */}
				{dash.groups.length > GROUP_SEARCH_FROM && (
					<div className='w-56 [&_label]:sr-only'>
						<SearchField
							label={t('searchGroups')}
							placeholder={t('searchGroups')}
							value={query}
							onValueChange={setQuery}
						/>
					</div>
				)}
			</div>
			{/* relative: the sr-only text in a row would otherwise escape the scroller and widen the page. */}
			<div className='relative overflow-x-auto'>
				<table className='w-full min-w-[36rem] text-sm tabular-nums'>
					<thead>
						<tr className='border-b border-border text-left text-xs text-secondary'>
							<th className='px-3 pb-2 font-medium'>
								<span className='sr-only'>{t('groups')}</span>
							</th>
							{windows.map(w => (
								<th key={w.key} className='px-3 pb-2 font-medium'>
									{w.label}
								</th>
							))}
							<th className='px-3 pb-2 font-medium'>{t('sliceColumn')}</th>
							<th className='px-3 pb-2 font-medium'>{t('lastUseColumn')}</th>
						</tr>
					</thead>
					<tbody>
						{shown.map(g => {
							const moved = movedAway(g)
							return (
								<tr
									key={groupKey(g.groupId)}
									className='border-b border-(--border-subtle) align-top last:border-0'
								>
									<th scope='row' className='max-w-56 px-3 py-3 text-left font-normal'>
										<span className='flex min-w-0 items-center gap-2'>
											<GroupDot color={g.color} />
											<span className='truncate font-medium'>{g.name}</span>
											{g.watchOnly && <WatchOnlyMark />}
										</span>
										{moved && <MovedNote group={g} movedTo={movedTo(g)} />}
									</th>
									{windows.map(w => (
										<td key={w.key} className={cn('px-3 py-3', moved && 'opacity-60')}>
											<GroupWindow
												pct={w.pct(g)}
												color={g.color}
												slotted={g.slicePct !== null}
												watchPct={w.watchPct}
											/>
											{w.cost && <GroupCost {...w.cost(g)} />}
										</td>
									))}
									<td className='px-3 py-3 whitespace-nowrap'>
										<SliceCell group={g} hasFiveHour={dash.hasFiveHour} />
									</td>
									<td className='px-3 py-3 whitespace-nowrap'>
										<LastUseCell group={g} now={now} />
									</td>
								</tr>
							)
						})}
					</tbody>
				</table>
			</div>
			<AccordionRoot>
				<AccordionList
					items={[
						{
							title: t('devicesAndModels'),
							content: <ModelMix groups={dash.groups} />,
						},
					]}
				/>
			</AccordionRoot>
		</section>
	)
}

/** Points of a window's limit the watch-only groups spent, which come off every slice. */
function watchPctOf<T extends { watchOnly: boolean }>(rows: T[], pct: (row: T) => number) {
	let sum = 0
	for (const row of rows) {
		if (row.watchOnly) {
			sum += pct(row)
		}
	}
	return sum
}

/** A group's figure in one window. Against a slice the track runs to twice the nominal slice, the line
 *  at what watch-only groups left of it, the overrun past it in red; without one, the plain account share. */
function GroupWindow({
	pct,
	color,
	slotted,
	watchPct,
}: {
	pct: number
	color: string
	slotted: boolean
	watchPct: number
}) {
	const max = slotted ? SLICE_TRACK_MAX : 100
	// pct is of the slice watch-only groups left, the track of the nominal slice. Same 1% floor as groupBudgetPct.
	const left = slotted ? Math.max(0.01, 1 - watchPct / 100) : 1
	const at = (p: number) => `${(Math.min(max, Math.max(0, p * left)) / max) * 100}%`
	return (
		<div className='flex items-center gap-3'>
			<span className='relative flex h-1.5 min-w-16 flex-1 rounded-full bg-(--surface-muted)' aria-hidden>
				<span
					className={cn('rounded-l-full', pct >= 100 || 'rounded-r-full', pct > 0 && 'min-w-1')}
					style={{ backgroundColor: color, width: at(Math.min(100, pct)) }}
				/>
				{slotted && pct > 100 && <span className='rounded-r-full bg-danger' style={{ width: at(pct - 100) }} />}
				{slotted && (
					<span
						className='absolute -inset-y-1 border-l border-secondary transition-[left]'
						style={{ left: at(100) }}
					/>
				)}
			</span>
			<span className={cn('w-14 shrink-0 text-right font-medium', overrun(pct))}>{formatPct(pct)}</span>
		</div>
	)
}

/** Dollars the group spent in a window at list prices, against its cap when it has one. */
function GroupCost({ spent, limit }: { spent: number; limit: number | null }) {
	const t = useTranslations('dash.overview')
	if (limit === null) {
		return <span className='mt-1.5 block text-xs text-secondary'>{formatUsd(spent)}</span>
	}
	return (
		<span className={cn('mt-1.5 block text-xs', spent >= limit ? 'text-danger' : 'text-secondary')}>
			{t('costOf', { limit: formatUsd(limit), spent: formatUsd(spent) })}
		</span>
	)
}

/** The group's share of the account, and what is really left of it in a window where
 *  watch-only usage came off the top. */
function SliceCell({ group: g, hasFiveHour }: { group: LiveGroupUsage; hasFiveHour: boolean }) {
	const t = useTranslations('dash.overview')
	const tGroups = useTranslations('dash.groups')
	if (g.slicePct === null) {
		return <span className='text-xs text-secondary'>{g.watchOnly ? tGroups('watchOnly') : ''}</span>
	}
	const pct = formatPctNumber(g.slicePct)
	const windows = [
		{ label: '5h', left: hasFiveHour ? g.sessionSliceLeftPct : null },
		{ label: t('week'), left: g.weeklySliceLeftPct },
	]
	const left = []
	for (const w of windows) {
		if (w.left !== null && formatPctNumber(w.left) !== pct) {
			left.push(`${w.label} ${formatPctNumber(w.left)}%`)
		}
	}
	return (
		<>
			{pct}%
			{left.length > 0 && (
				<span className='block text-xs text-secondary'>{t('sliceReal', { left: left.join(', ') })}</span>
			)}
		</>
	)
}

/** The group's device that metered last, so the table says who is spending the account now. */
function LastUseCell({ group: g, now }: { group: LiveGroupUsage; now: number }) {
	const t = useTranslations('dash.overview')
	let last: LiveGroupUsage['devices'][number] | undefined
	for (const d of g.devices) {
		if (d.lastUsedAt !== null && (last?.lastUsedAt ?? '') < d.lastUsedAt) {
			last = d
		}
	}
	if (last?.lastUsedAt == null) {
		return null
	}
	const live = now > 0 && now - Date.parse(last.lastUsedAt) < IN_USE_MS
	return (
		<span className='flex items-center gap-2'>
			{live && (
				<span title={t('inUseNow')} className='size-2 shrink-0 rounded-full bg-success'>
					<span className='sr-only'>{t('inUseNow')}</span>
				</span>
			)}
			<span className='max-w-32 truncate'>{last.name}</span>
			<span className='text-xs text-secondary'>
				<RelativeTime date={new Date(last.lastUsedAt)} />
			</span>
		</span>
	)
}

function MovedNote({ group: g, movedTo }: { group: LiveGroupUsage; movedTo: string | null }) {
	const t = useTranslations('dash.overview')
	return (
		<p className='mt-1 text-xs whitespace-normal text-secondary'>
			{movedTo
				? t.rich('movedTo', {
						account: movedTo,
						mark: chunks => <span className='text-foreground'>{chunks}</span>,
						time: () => <RelativeTime date={g.lastUsedAt === null ? null : new Date(g.lastUsedAt)} />,
					})
				: t('moved')}
		</p>
	)
}

const BUCKETS = [
	{ key: 'tokensIn', tokens: (t: TokenTotals) => t.inputTokens, fill: 'bg-foreground/90' },
	{ key: 'tokensOut', tokens: (t: TokenTotals) => t.outputTokens, fill: 'bg-foreground/65' },
	{ key: 'tokensCacheWrite', tokens: (t: TokenTotals) => t.cacheCreationTokens, fill: 'bg-foreground/45' },
	{ key: 'tokensCacheRead', tokens: (t: TokenTotals) => t.cacheReadTokens, fill: 'bg-foreground/25' },
] as const

/** Each group's machines beside the models they ran, every model a bar split
 *  into token kinds. Bar length is against the busiest model on the account,
 *  so rows compare across groups. */
function ModelMix({ groups }: { groups: LiveGroupUsage[] }) {
	const t = useTranslations('dash.overview')
	const maxTokens = Math.max(0, ...groups.flatMap(g => g.models.map(m => m.totals.totalTokens)))
	return (
		<div className='flex flex-col'>
			<ul className='flex flex-wrap gap-x-4 gap-y-1 pb-3 text-xs text-secondary'>
				{BUCKETS.map(b => (
					<li key={b.key} className='flex items-center gap-1.5'>
						<span className={cn('size-2.5 rounded-[3px]', b.fill)} />
						{t(b.key)}
					</li>
				))}
			</ul>
			{groups.map(g => (
				<div
					key={groupKey(g.groupId)}
					className='grid gap-3 border-t py-4 md:grid-cols-[12rem_minmax(0,1fr)] md:gap-6'
				>
					<div className='flex min-w-0 flex-col gap-1.5'>
						<p className='flex min-w-0 items-center gap-2 text-sm font-medium'>
							<GroupDot color={g.color} />
							<span className='truncate'>{g.name}</span>
						</p>
						<ul className='text-xs'>
							{g.devices.map(d => (
								<li key={d.id} className='flex justify-between gap-3 py-0.5'>
									<span className='truncate'>{d.name}</span>
									<span className='shrink-0 text-secondary'>
										<RelativeTime date={d.lastSeenAt === null ? null : new Date(d.lastSeenAt)} />
									</span>
								</li>
							))}
						</ul>
					</div>
					<ul className='flex flex-col gap-3'>
						{g.models.map(m => (
							<ModelRow key={m.model} model={m} maxTokens={maxTokens} />
						))}
					</ul>
				</div>
			))}
		</div>
	)
}

function ModelRow({ model: m, maxTokens }: { model: ModelUsage; maxTokens: number }) {
	const t = useTranslations('dash.overview')
	const buckets = BUCKETS.map(b => ({ ...b, value: b.tokens(m.totals) })).filter(b => b.value > 0)
	const readout = buckets.map(b => `${t(b.key)} ${formatTokens(b.value)}`).join(', ')
	return (
		<li className='grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 text-sm md:grid-cols-[9rem_minmax(0,1fr)_7rem_4.5rem]'>
			<span className='truncate' title={m.model}>
				{m.label}
			</span>
			<div className='col-span-2 row-start-2 min-w-0 md:col-span-1 md:row-start-auto'>
				<TooltipRoot>
					<TooltipTrigger>
						<button
							type='button'
							aria-label={`${m.label}: ${readout}`}
							className='flex h-2.5 min-w-1 gap-0.5 overflow-hidden rounded-[4px] outline-offset-2'
							style={{ width: `${maxTokens > 0 ? (m.totals.totalTokens / maxTokens) * 100 : 0}%` }}
						>
							{buckets.map(b => (
								<span
									key={b.key}
									className={cn('min-w-0.5 basis-0', b.fill)}
									style={{ flexGrow: b.value }}
								/>
							))}
						</button>
					</TooltipTrigger>
					<TooltipContent>
						<span className='grid grid-cols-[auto_auto] gap-x-4 tabular-nums'>
							{buckets.map(b => (
								<Fragment key={b.key}>
									<span>{t(b.key)}</span>
									<span className='text-right'>{formatTokens(b.value)}</span>
								</Fragment>
							))}
						</span>
					</TooltipContent>
				</TooltipRoot>
			</div>
			<span className='hidden text-right whitespace-nowrap text-secondary tabular-nums md:block'>
				{t('modelRequests', { count: m.requests })}
			</span>
			<span className='text-right font-medium tabular-nums'>{formatUsd(m.costUsd)}</span>
		</li>
	)
}

export function SliceBar({ label, pct, color }: { label: string; pct: number; color: string }) {
	return (
		<div className='flex items-center gap-2 text-xs'>
			<span className='w-10 shrink-0 text-secondary'>{label}</span>
			<UsageBar pct={pct} color={color} />
			<span className={cn('w-14 shrink-0 text-right text-sm font-medium tabular-nums', overrun(pct))}>
				{formatPct(pct)}
			</span>
		</div>
	)
}

/** Laid out like a meter beside it: label row, then the figure on the same baseline. */
function Spend({ dash }: { dash: DashboardDTO }) {
	const t = useTranslations('dash.overview')
	return (
		<div className={cn(TILE, 'flex flex-col gap-4')}>
			<p className='flex min-h-7 items-center text-base font-medium'>{t('spendWeek')}</p>
			<AnimatedCounter value={dash.spend.week.costUsd} prefix='$' decimals={2} locale='en-US' animateOnView />
			<p className='text-xs text-secondary'>
				{formatTokens(billableTokens(dash.spend.week.totals))} · {formatUsd(dash.spend.month.costUsd)}{' '}
				{t('month')}
			</p>
		</div>
	)
}
