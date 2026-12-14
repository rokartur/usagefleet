import type { CSSProperties } from 'react'
import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react'
import { Badge } from '@rokartur/ui/badge'
import { SearchField } from '@rokartur/ui/search-field'
import { SegmentedControlList, SegmentedControlRoot } from '@rokartur/ui/segmented-control'
import { SparklinePlot, SparklineRoot } from '@rokartur/ui/sparkline'
import { TooltipContent, TooltipRoot, TooltipTrigger } from '@rokartur/ui/tooltip'
import { IconCheck, IconEyeOff } from '@tabler/icons-react'
import { Link } from '@tanstack/react-router'
import type { DashboardDTO, HistoryDTO, LiveGroupUsage } from '@usagefleet/server'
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
import { billableTokens, LIMITS_STALE_MS, utcDay } from '@usagefleet/shared/usage'
import { cn } from 'cn'
import { useLocale, useTranslations } from 'use-intl'
import { ConfirmAction } from '@/components/ConfirmAction'
import { InstallCommand } from '@/components/InstallCommand'
import { RelativeTime } from '@/components/RelativeTime'
import { ResetCountdown } from '@/components/ResetCountdown'
import { Num, overrun, PANEL, SLICE_TRACK_MAX, UsageBar, WatchOnlyMark } from '@/components/usage-ui'
import { useMounted } from '@/hooks/use-mounted'
import { hideClaudeAccount } from '@/lib/actions'
import { buttonClassName } from '@/lib/link-button'
import { stackPool } from '@/lib/stack-pool'
import type { ResetStep, StackedDashboard } from '@/lib/stack-pool'
import { periodBounds, usageView } from '@/lib/usage-view'

const POLL_MS = 5000
const NO_POOL: Parameters<typeof stackPool>[1] = []
// A turn waiting on a long tool call writes no usage for minutes; the collector itself sends every 15 s.
const IN_USE_MS = 5 * 60 * 1000
const GROUP_SEARCH_FROM = 6
// The fleet page lists every device; past this many, badges would bury the callout.
const QUIET_SHOWN = 8
const BUCKETS = [
	{ key: 'tokensIn', tokens: (t: TokenTotals) => t.inputTokens, fill: 'bg-foreground/90' },
	{ key: 'tokensOut', tokens: (t: TokenTotals) => t.outputTokens, fill: 'bg-foreground/65' },
	{ key: 'tokensCacheWrite', tokens: (t: TokenTotals) => t.cacheCreationTokens, fill: 'bg-foreground/45' },
	{ key: 'tokensCacheRead', tokens: (t: TokenTotals) => t.cacheReadTokens, fill: 'bg-foreground/25' },
] as const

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
	// An offline collector gets no badge: the report age beside it already says so.
	const offline = !pollDown && reportAge > LIMITS_STALE_MS
	const source = dash.source === 'sub' ? t('sourceSub') : dash.source === 'api' ? t('sourceApi') : t('sourceNone')
	return (
		<p className='flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-secondary'>
			{!offline && (
				<Badge tone={pollDown ? 'warning' : 'success'} size='sm'>
					{pollDown ? t('reconnecting') : t('live')}
				</Badge>
			)}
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

/** One limit window: the account's figure, and each group's share of it. `points` are of one account,
 *  so a pool of six holds 600 of them. */
interface LimitWindow {
	key: string
	label: string
	pct: number
	limit: number
	resetsAt: string | null
	resets: ResetStep[]
	projection?: DashboardDTO['sessionProjection']
	/** Against the group's slice, or against the whole limit for a watch-only group. */
	groupPct: (g: LiveGroupUsage) => number
	points: (d: DashboardDTO, groupId: string | null) => number
	/** Of the limit, in percent: what the watch-only groups spent comes off every slice. */
	watchPct: number
	cost?: (g: LiveGroupUsage) => { spent: number; limit: number | null }
}

function limitWindows(dash: StackedDashboard, weeklyLabel: string): LimitWindow[] {
	const groupOf = (d: DashboardDTO, id: string | null) => d.groups.find(g => g.groupId === id)
	const windows: LimitWindow[] = []
	if (dash.hasFiveHour) {
		windows.push({
			key: '5h',
			label: '5h',
			pct: dash.fiveHourPct,
			limit: dash.limit,
			resetsAt: dash.fiveHourResetsAt,
			resets: dash.fiveHourResets,
			projection: dash.sessionProjection,
			groupPct: g => g.sessionBudgetPct,
			points: (d, id) => groupOf(d, id)?.sessionAccountPct ?? 0,
			watchPct: (watchPctOf(dash.groups, g => g.sessionAccountPct) * 100) / dash.limit,
			cost: g => ({ limit: g.sessionCostLimitUsd, spent: g.sessionCostUsd }),
		})
	}
	windows.push({
		key: 'week',
		label: weeklyLabel,
		pct: dash.sevenDayPct,
		limit: dash.limit,
		resetsAt: dash.sevenDayResetsAt,
		resets: dash.sevenDayResets,
		groupPct: g => g.weeklyBudgetPct,
		points: (d, id) => groupOf(d, id)?.weeklyAccountPct ?? 0,
		watchPct: (watchPctOf(dash.groups, g => g.weeklyAccountPct) * 100) / dash.limit,
		cost: g => ({ limit: g.weeklyCostLimitUsd, spent: g.weeklyCostUsd }),
	})
	for (const limit of dash.modelLimits) {
		windows.push({
			key: limit.model,
			label: limit.label,
			pct: limit.pct,
			limit: limit.limit,
			resetsAt: limit.resetsAt,
			resets: limit.resets,
			// Absent from the split means no events of this model in its window.
			groupPct: g => limit.groups.find(x => x.groupId === g.groupId)?.budgetPct ?? 0,
			points: (d, id) =>
				d.modelLimits.find(m => m.model === limit.model)?.groups.find(x => x.groupId === id)?.accountPct ?? 0,
			watchPct: (watchPctOf(limit.groups, g => g.accountPct) * 100) / limit.limit,
		})
	}
	return windows
}

/** The overview for one Anthropic account at a time, a provider's pooled accounts stacked into
 *  one: the limits on top, the groups ranked under them. With several accounts the account cards
 *  pick which. Polls the whole set at once: /api/dashboard answers for all of them.
 *  `poll: false` renders `initial` as the route loader last returned it — the
 *  admin's per-user view, where /api/dashboard would answer with the viewer's
 *  own accounts, not these. */
export function LiveDashboard({
	initial,
	setup,
	poll = true,
	pool = NO_POOL,
	history,
}: {
	initial: DashboardDTO[]
	setup: SetupState | null
	poll?: boolean
	pool?: Parameters<typeof stackPool>[1]
	/** Every account's usage per day, for the groups' trend lines. Undefined while it loads. */
	history?: HistoryDTO
}) {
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

	if (!dash?.connected) {
		return <SetupRail setup={setup} />
	}

	const windows = limitWindows(dash, tUsage('weekly'))
	return (
		<div className='flex flex-col gap-4'>
			<StatusLine dash={dash} now={now} pollDown={pollDown} />
			<LimitStrip dash={dash} dashes={dashes} windows={windows} onSelect={setSelected} now={now} />
			<OutsideCallout dash={dash} now={now} />
			<GroupBoard dash={dash} dashes={dashes} windows={windows} now={now} history={history} />
		</div>
	)
}

/** The limits of the account shown, then a card for every account behind the dashboard. With
 *  several dashboards a card is the switch, and a pooled account's card picks its pool. */
function LimitStrip({
	dash,
	dashes,
	windows,
	onSelect,
	now,
}: {
	dash: StackedDashboard
	dashes: StackedDashboard[]
	windows: LimitWindow[]
	onSelect: (key: string) => void
	now: number
}) {
	const t = useTranslations('dash.overview')
	const accountName = useAccountName()
	const cards = dashes.flatMap(owner => owner.accounts.map(account => ({ account, owner })))
	return (
		<section className={cn(PANEL, 'flex flex-col gap-5 p-5')}>
			<h2 className='flex items-baseline gap-2 text-sm font-medium'>
				<span className='truncate'>{accountName(dash)}</span>
				{dash.accounts.length > 1 && (
					<span className='shrink-0 text-xs font-normal text-secondary'>
						{t('accountCount', { count: dash.accounts.length })}
					</span>
				)}
			</h2>
			<div className='grid grid-cols-[repeat(auto-fit,minmax(12rem,1fr))] gap-x-6 gap-y-5'>
				{windows.map(w => {
					const ofLimit = (w.pct / w.limit) * 100
					return (
						<div key={w.key} className='flex min-w-0 flex-col gap-2'>
							<p className='flex items-baseline justify-between gap-3'>
								<span className='text-sm text-secondary'>{w.label}</span>
								<span className={cn('text-xl font-medium tabular-nums', overrun(ofLimit))}>
									{formatPct(ofLimit)}
								</span>
							</p>
							<UsageBar pct={ofLimit} />
							{/* The next account back only: the cards below say where the rest stand. */}
							<div className='text-xs text-secondary'>
								<ResetCountdown
									resetsAt={w.resetsAt}
									projection={w.projection}
									steps={w.resets.slice(0, 1).map(s => ({ at: s.at, pct: (s.pct / w.limit) * 100 }))}
								/>
							</div>
						</div>
					)
				})}
				<Spend dash={dash} />
			</div>
			{cards.length > 1 && (
				<ul
					aria-label={t('accountSwitcher')}
					className='grid grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2 border-t pt-5'
				>
					{cards.map(({ account, owner }) => (
						<AccountCard
							key={accountKey(account)}
							account={account}
							owner={owner}
							shown={owner === dash}
							switchable={dashes.length > 1}
							onSelect={onSelect}
							now={now}
						/>
					))}
				</ul>
			)}
		</section>
	)
}

function AccountCard({
	account: a,
	owner,
	shown,
	switchable,
	onSelect,
	now,
}: {
	account: DashboardDTO
	owner: StackedDashboard
	shown: boolean
	switchable: boolean
	onSelect: (key: string) => void
	now: number
}) {
	const t = useTranslations('dash.overview')
	const accountName = useAccountName()
	const stale = now > 0 && a.reportedAt !== null && now - Date.parse(a.reportedAt) > LIMITS_STALE_MS
	const devices = a.groups.reduce((sum, g) => sum + g.devices.length, 0)
	// A pooled account leaves through the pool, not from here.
	const hideId = devices === 0 && owner.accounts.length === 1 ? a.accountId : null
	return (
		<li
			className={cn(
				'relative flex min-w-0 flex-col gap-1.5 rounded-[12px] border px-3 py-2.5',
				shown && switchable && 'bg-surface-muted',
			)}
		>
			<div className='flex min-h-7 items-center gap-2 text-xs'>
				{switchable ? (
					// The stretched button makes the whole card the switch, keyboard included.
					<button
						type='button'
						aria-pressed={shown}
						onClick={() => onSelect(accountKey(owner))}
						className='min-w-0 truncate text-left font-medium after:absolute after:inset-0 after:rounded-[12px] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-accent-strong'
					>
						{accountName(a)}
					</button>
				) : (
					<span className='min-w-0 truncate font-medium'>{accountName(a)}</span>
				)}
				{stale && <span className='size-1.5 shrink-0 rounded-full bg-warning' aria-hidden />}
				{hideId !== null && (
					// Above the stretched button, so the click opens the dialog, not the switch.
					<span className='relative z-10 ml-auto'>
						<ConfirmAction
							action={hideClaudeAccount}
							id={hideId}
							title={t('hideAccountTitle', { name: accountName(a) })}
							description={t('hideAccountDescription')}
							confirmLabel={t('hideAccount')}
							successMessage={t('hiddenAccount', { name: accountName(a) })}
						>
							<IconEyeOff aria-hidden />
							<span className='sr-only'>{t('hideAccount')}</span>
						</ConfirmAction>
					</span>
				)}
			</div>
			{a.hasFiveHour && <AccountBar label='5h' pct={a.fiveHourPct} />}
			<AccountBar label={t('week')} pct={a.sevenDayPct} />
		</li>
	)
}

function AccountBar({ label, pct }: { label: string; pct: number }) {
	return (
		<div className='grid grid-cols-[2.25rem_minmax(0,1fr)_3rem] items-center gap-2 text-xs'>
			<span className='text-secondary'>{label}</span>
			<UsageBar pct={pct} />
			<span className={cn('text-right tabular-nums', overrun(pct))}>{formatPct(pct)}</span>
		</div>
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
		<section
			className={cn(
				PANEL,
				'grid grid-cols-1 items-center gap-x-4 gap-y-2.5 px-5 py-4 text-xs sm:grid-cols-[10rem_minmax(0,1fr)]',
			)}
		>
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
						{quiet.slice(0, QUIET_SHOWN).map(d => (
							<li key={d.id}>
								<Badge size='sm'>
									{d.name} · <RelativeTime date={d.lastSeenAt} />
								</Badge>
							</li>
						))}
						{quiet.length > QUIET_SHOWN && (
							<li>
								<Badge size='sm'>+{quiet.length - QUIET_SHOWN}</Badge>
							</li>
						)}
					</ul>
				</>
			)}
		</section>
	)
}

/** The groups with usage on this account, ranked by how much of their slice the picked window
 *  took. A row picks the group the panel beside it shows; below xl the panel opens under the row. */
function GroupBoard({
	dash,
	dashes,
	windows,
	now,
	history,
}: {
	dash: StackedDashboard
	dashes: StackedDashboard[]
	windows: LimitWindow[]
	now: number
	history?: HistoryDTO
}) {
	const t = useTranslations('dash.overview')
	const tUsage = useTranslations('dash.usage')
	const tGroups = useTranslations('dash.groups')
	const accountName = useAccountName()
	const headingId = useId()
	const panelId = useId()
	const [query, setQuery] = useState('')
	const [filterKey, setFilterKey] = useState('all')
	const [windowKey, setWindowKey] = useState<string | null>(null)
	/** Key of the group detailed: null for the top row, '' for none. */
	const [picked, setPicked] = useState<string | null>(null)
	const w = windows.find(x => x.key === windowKey) ?? windows[0]

	const filters = [
		{ key: 'all', label: t('filterAll'), test: (_g: LiveGroupUsage) => true },
		{
			key: 'over',
			label: t('filterOver'),
			test: (g: LiveGroupUsage) => g.slicePct !== null && roundTenth(w.groupPct(g)) >= 100,
		},
		{ key: 'live', label: t('inUseNow'), test: (g: LiveGroupUsage) => inUse(lastUse(g)?.lastUsedAt ?? null, now) },
		{ key: 'watch', label: tGroups('watchOnly'), test: (g: LiveGroupUsage) => g.watchOnly },
	]
	const filter = filters.find(f => f.key === filterKey) ?? filters[0]
	const filterOptions = []
	for (const f of filters) {
		const count = dash.groups.filter(f.test).length
		// An empty filter is noise, unless it is the one picked: its rows just ran out.
		if (count > 0 || f === filter) {
			filterOptions.push({
				accessory: <span className='text-(--text-muted) tabular-nums'>{count}</span>,
				label: f.label,
				value: f.key,
			})
		}
	}
	const needle = query.trim().toLowerCase()
	// Watch-only groups hold no slice, so they rank after every group that does.
	const shown = dash.groups
		.filter(g => filter.test(g) && g.name.toLowerCase().includes(needle))
		.toSorted((a, b) => Number(a.slicePct === null) - Number(b.slicePct === null) || w.groupPct(b) - w.groupPct(a))
	const current = picked === null ? shown[0] : shown.find(g => groupKey(g.groupId) === picked)

	const trend = history ? groupTrend(history) : null
	const columns = trend ? 7 : 6
	// Against the busiest model on the account, so bars compare across groups.
	const maxTokens = Math.max(0, ...dash.groups.flatMap(g => g.models.map(m => m.totals.totalTokens)))
	// Where a group that left this account went: the one its devices are on now.
	const movedTo = (g: LiveGroupUsage) => {
		const other = dashes.find(
			d => d !== dash && d.groups.some(x => x.groupId === g.groupId && x.devices.length > 0),
		)
		return other ? accountName(other) : null
	}
	const detail = (g: LiveGroupUsage) => (
		<GroupDetail dash={dash} group={g} window={w} windows={windows} movedTo={movedTo(g)} maxTokens={maxTokens} />
	)

	return (
		<div className='grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_24rem]'>
			<section aria-labelledby={headingId} className={PANEL}>
				<div className='flex min-h-13 flex-wrap items-center gap-x-3 gap-y-2 border-b px-5 py-2.5'>
					<h2 id={headingId} className='text-sm font-medium'>
						<abbr title={t('sliceHint')} className='no-underline'>
							{t('groups')}
						</abbr>{' '}
						<span className='font-normal text-secondary tabular-nums'>{dash.groups.length}</span>
					</h2>
					{/* A handful of rows reads at a glance; search and filters earn their room once it scrolls. */}
					{dash.groups.length > GROUP_SEARCH_FROM && (
						<>
							<div className='w-48 [&_label]:sr-only'>
								<SearchField
									label={t('searchGroups')}
									placeholder={t('searchGroups')}
									value={query}
									onValueChange={setQuery}
								/>
							</div>
							<div className='min-w-0 [&_label]:sr-only'>
								<SegmentedControlRoot
									label={t('filter')}
									value={filter.key}
									onValueChange={setFilterKey}
									options={filterOptions}
								>
									<SegmentedControlList />
								</SegmentedControlRoot>
							</div>
						</>
					)}
					{windows.length > 1 && (
						<div className='ml-auto min-w-0 [&_label]:sr-only'>
							<SegmentedControlRoot
								label={t('window')}
								value={w.key}
								onValueChange={setWindowKey}
								options={windows.map(x => ({ label: x.label, value: x.key }))}
							>
								<SegmentedControlList />
							</SegmentedControlRoot>
						</div>
					)}
				</div>
				{/* relative: the sr-only text in a row would otherwise escape the scroller and widen the page. */}
				<div className='@container relative overflow-x-auto px-2'>
					<table className='w-full text-sm tabular-nums'>
						<thead>
							<tr className='border-b border-(--border-subtle) text-left text-xs text-secondary'>
								<th className='px-3 py-2.5 font-normal'>
									<span className='sr-only'>{t('groups')}</span>
								</th>
								<th className='px-3 py-2.5 font-normal max-lg:hidden'>{t('sliceColumn')}</th>
								<th className='px-3 py-2.5 font-normal'>
									{t('sliceUsed')} · {w.label}
								</th>
								<th className='px-3 py-2.5 text-right font-normal max-sm:hidden'>
									{t('ofLimitColumn')}
								</th>
								<th className='px-3 py-2.5 text-right font-normal max-sm:hidden'>{tUsage('cost')}</th>
								{trend && (
									<th className='px-3 py-2.5 font-normal max-lg:hidden'>{tUsage('period30d')}</th>
								)}
								<th className='px-3 py-2.5 font-normal max-md:hidden'>{t('lastUseColumn')}</th>
							</tr>
						</thead>
						<tbody>
							{shown.map(g => {
								const key = groupKey(g.groupId)
								const on = g === current
								const detailId = `${headingId}-${key}`
								const moved = movedAway(g)
								const usage = trend?.series.find(s => s.key === key)
								const cost = w.cost?.(g)
								return (
									<Fragment key={key}>
										<tr
											className={cn(
												'relative border-b border-(--border-subtle) align-top hover:bg-surface-muted/60',
												on && 'bg-surface-muted shadow-[inset_3px_0_0_var(--accent)]',
											)}
										>
											<th scope='row' className='max-w-60 px-3 py-3 text-left font-normal'>
												<span className='flex min-w-0 items-center gap-2'>
													{/* The stretched button makes the whole row the pick, keyboard included. */}
													<button
														type='button'
														aria-expanded={picked === key}
														aria-controls={`${detailId} ${panelId}`}
														onClick={() => setPicked(on ? '' : key)}
														className='flex min-w-0 items-center gap-2 text-left after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-accent-strong focus-visible:after:ring-inset'
													>
														<GroupDot color={g.color} />
														<span className='truncate font-medium'>{g.name}</span>
													</button>
													{g.watchOnly && <WatchOnlyMark />}
												</span>
												<span className='mt-1 block pl-4 text-xs whitespace-nowrap text-secondary'>
													{t('groupContents', {
														devices: g.devices.length,
														models: g.models.length,
													})}
												</span>
												{moved && <MovedNote group={g} movedTo={movedTo(g)} />}
											</th>
											<td className='px-3 py-3 whitespace-nowrap max-lg:hidden'>
												<SliceCell group={g} hasFiveHour={dash.hasFiveHour} />
											</td>
											<td className={cn('px-3 py-3 sm:min-w-44', moved && 'opacity-60')}>
												<GroupWindow
													pct={w.groupPct(g)}
													color={g.color}
													slotted={g.slicePct !== null}
													watchPct={w.watchPct}
												/>
											</td>
											<td className='px-3 py-3 text-right max-sm:hidden'>
												{formatPct((w.points(dash, g.groupId) / w.limit) * 100)}
											</td>
											<td className='px-3 py-3 text-right whitespace-nowrap max-sm:hidden'>
												{cost && <GroupCost {...cost} />}
											</td>
											{trend && (
												<td
													className='px-3 py-3 max-lg:hidden'
													style={
														{
															'--accent': g.color,
															'--accent-strong': g.color,
														} as CSSProperties
													}
												>
													{usage && (
														<SparklineRoot
															data={usage.trend}
															label={g.name}
															width={96}
															height={22}
															interactive={false}
															className='w-24'
														>
															<SparklinePlot />
														</SparklineRoot>
													)}
												</td>
											)}
											<td className='px-3 py-3 whitespace-nowrap max-md:hidden'>
												<LastUseCell group={g} now={now} />
											</td>
										</tr>
										{on && picked !== null && (
											<tr id={detailId} className='border-b border-(--border-subtle) xl:hidden'>
												<td colSpan={columns} className='px-3 pt-2 pb-5'>
													{/* Pinned to the scroller's visible width: on a phone the table scrolls sideways, the detail does not. */}
													<div className='sticky left-3 w-[calc(100cqw-1.5rem)]'>
														{detail(g)}
													</div>
												</td>
											</tr>
										)}
									</Fragment>
								)
							})}
							{shown.length === 0 && (
								<tr>
									<td colSpan={columns} className='px-3 py-6 text-center text-secondary'>
										{t('noGroupMatch')}
									</td>
								</tr>
							)}
						</tbody>
					</table>
				</div>
			</section>
			<aside
				id={panelId}
				aria-label={current?.name}
				className={cn(
					PANEL,
					'max-xl:hidden xl:sticky xl:top-17 xl:max-h-[calc(100dvh-5.25rem)] xl:overflow-y-auto',
				)}
			>
				{current ? (
					<>
						<div className='flex min-h-13 items-center gap-2 border-b px-5 py-2.5'>
							<GroupDot color={current.color} />
							<h3 className='truncate text-sm font-medium'>{current.name}</h3>
							{current.watchOnly && <WatchOnlyMark />}
						</div>
						<div className='p-5'>{detail(current)}</div>
					</>
				) : (
					<p className='p-5 text-sm text-secondary'>{t('pickGroup')}</p>
				)}
			</aside>
		</div>
	)
}

/** Each group's billable tokens per day over the last 30 days. */
function groupTrend(history: HistoryDTO) {
	const [lo, hi] = periodBounds('30d', '', '')
	return usageView(history.rows, { dim: 'group', hi, lo, metric: 'billable', today: utcDay(new Date()) })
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
		return formatUsd(spent)
	}
	return (
		<span className={cn(spent >= limit && 'text-danger')}>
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
function lastUse(g: LiveGroupUsage) {
	let last: LiveGroupUsage['devices'][number] | undefined
	for (const d of g.devices) {
		if (d.lastUsedAt !== null && (last?.lastUsedAt ?? '') < d.lastUsedAt) {
			last = d
		}
	}
	return last
}

function inUse(lastUsedAt: string | null, now: number) {
	return now > 0 && lastUsedAt !== null && now - Date.parse(lastUsedAt) < IN_USE_MS
}

function LastUseCell({ group: g, now }: { group: LiveGroupUsage; now: number }) {
	const t = useTranslations('dash.overview')
	const last = lastUse(g)
	if (last?.lastUsedAt == null) {
		return null
	}
	return (
		<>
			<span className='flex items-center gap-2'>
				{inUse(last.lastUsedAt, now) && (
					<span title={t('inUseNow')} className='size-2 shrink-0 rounded-full bg-success'>
						<span className='sr-only'>{t('inUseNow')}</span>
					</span>
				)}
				<span className='max-w-32 truncate'>{last.name}</span>
			</span>
			<span className='mt-1 block text-xs text-secondary'>
				<RelativeTime date={new Date(last.lastUsedAt)} />
			</span>
		</>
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

/** One group in full: every window against its slice, the pooled accounts it spent in the picked
 *  window, its machines, and the models they ran, every model a bar split into token kinds. */
function GroupDetail({
	dash,
	group: g,
	window: w,
	windows,
	movedTo,
	maxTokens,
}: {
	dash: StackedDashboard
	group: LiveGroupUsage
	window: LimitWindow
	windows: LimitWindow[]
	movedTo: string | null
	maxTokens: number
}) {
	const t = useTranslations('dash.overview')
	const accountName = useAccountName()
	const spent = []
	if (dash.accounts.length > 1) {
		for (const a of dash.accounts) {
			const points = w.points(a, g.groupId)
			if (points > 0) {
				spent.push({ key: accountKey(a), name: accountName(a), points })
			}
		}
		spent.sort((a, b) => b.points - a.points)
	}
	return (
		<div className='@container flex flex-col gap-5'>
			<dl className='grid grid-cols-2 gap-x-4 gap-y-3 @lg:grid-cols-4'>
				{windows.map(x => (
					<div key={x.key} className='min-w-0'>
						<dt className='text-xs text-secondary'>{x.label}</dt>
						<dd className={cn('text-lg font-medium tabular-nums', overrun(x.groupPct(g)))}>
							{formatPct(x.groupPct(g))}
						</dd>
						{x.cost && (
							<dd className='text-xs text-secondary'>
								<GroupCost {...x.cost(g)} />
							</dd>
						)}
					</div>
				))}
			</dl>
			<p className='text-xs text-secondary'>
				{t('sliceColumn')}: <SliceCell group={g} hasFiveHour={dash.hasFiveHour} />
			</p>
			{movedAway(g) && <MovedNote group={g} movedTo={movedTo} />}
			<div className='grid gap-5 @2xl:grid-cols-2'>
				{spent.length > 0 && (
					<div className='flex min-w-0 flex-col gap-1.5'>
						<p className='text-xs text-secondary'>{t('accountsSpent', { window: w.label })}</p>
						<ul className='flex flex-col gap-1.5 text-xs'>
							{spent.map(s => (
								<li
									key={s.key}
									className='grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)_3rem] items-center gap-3'
								>
									<span className='truncate'>{s.name}</span>
									<UsageBar pct={s.points} color={g.color} />
									<span className='text-right tabular-nums'>{formatPct(s.points)}</span>
								</li>
							))}
						</ul>
					</div>
				)}
				<div className='flex min-w-0 flex-col gap-1.5'>
					<p className='text-xs text-secondary'>{t('devices')}</p>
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
			</div>
			{g.models.length > 0 && (
				<div className='flex min-w-0 flex-col gap-2'>
					<div className='flex flex-wrap items-center justify-between gap-x-4 gap-y-1'>
						<p className='text-xs text-secondary'>{t('models')}</p>
						<ul className='flex flex-wrap gap-x-3 gap-y-1 text-xs text-secondary'>
							{BUCKETS.map(b => (
								<li key={b.key} className='flex items-center gap-1.5'>
									<span className={cn('size-2.5 rounded-[3px]', b.fill)} />
									{t(b.key)}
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
			)}
		</div>
	)
}

function ModelRow({ model: m, maxTokens }: { model: ModelUsage; maxTokens: number }) {
	const t = useTranslations('dash.overview')
	const buckets = BUCKETS.map(b => ({ ...b, value: b.tokens(m.totals) })).filter(b => b.value > 0)
	const readout = buckets.map(b => `${t(b.key)} ${formatTokens(b.value)}`).join(', ')
	return (
		<li className='grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 text-sm @md:grid-cols-[9rem_minmax(0,1fr)_7rem_4.5rem]'>
			<span className='truncate' title={m.model}>
				{m.label}
			</span>
			<div className='col-span-2 row-start-2 min-w-0 @md:col-span-1 @md:row-start-auto'>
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
			<span className='hidden text-right whitespace-nowrap text-secondary tabular-nums @md:block'>
				{t('modelRequests', { count: m.requests })}
			</span>
			<span className='text-right font-medium tabular-nums'>{formatUsd(m.costUsd)}</span>
		</li>
	)
}

/** Beside the limits: the week's spend at list prices, its tokens and the month's spend. */
function Spend({ dash }: { dash: DashboardDTO }) {
	const t = useTranslations('dash.overview')
	return (
		<div className='flex min-w-0 flex-col gap-2'>
			<p className='flex items-baseline justify-between gap-3'>
				<span className='text-sm text-secondary'>{t('spendWeek')}</span>
				<Num value={dash.spend.week.costUsd} format={formatUsd} className='text-xl font-medium' />
			</p>
			<p className='text-xs text-secondary'>
				{formatTokens(billableTokens(dash.spend.week.totals))} · {formatUsd(dash.spend.month.costUsd)}{' '}
				{t('month')}
			</p>
		</div>
	)
}
