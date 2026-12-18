import { useState } from 'react'
import { Badge } from '@rokartur/ui/badge'
import { Button } from '@rokartur/ui/button'
import { Checkbox } from '@rokartur/ui/checkbox'
import {
	EmptyStateActions,
	EmptyStateBody,
	EmptyStateDescription,
	EmptyStateIcon,
	EmptyStateRoot,
	EmptyStateTitle,
} from '@rokartur/ui/empty-state'
import { IconDevices, IconTrash } from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { formatPctNumber, formatUsd, OS_LABEL } from '@usagefleet/shared/format'
import { cn } from 'cn'
import { useTranslations } from 'use-intl'
import { AddDeviceForm } from '@/components/AddDeviceForm'
import { AutoRefresh } from '@/components/AutoRefresh'
import { ConfirmAction } from '@/components/ConfirmAction'
import {
	DeviceBlockingToggle,
	DevicePoolToggle,
	DeviceBulkBar,
	DeviceNotifySelect,
	RevokeDeviceButton,
} from '@/components/devices/DeviceActions'
import { GroupFormDialog } from '@/components/groups/GroupFormDialog'
import { RelativeTime } from '@/components/RelativeTime'
import { PANEL } from '@/components/usage-ui'
import { deleteGroup } from '@/lib/actions'
import { api, unwrap } from '@/lib/api'

export const Route = createFileRoute('/_dash/fleet')({
	loader: () => unwrap(api.fleet.get()),
	component: FleetRoute,
})

/** A viewer gets a status-only view; the server refuses its posts too. */
function FleetRoute() {
	const { viewer } = Route.useRouteContext()
	return viewer ? <ViewerFleet /> : <FleetPage />
}

/** Groups and their devices on one page: a group is a heading with its
 *  settings, its devices are the rows under it. */
function FleetPage() {
	const t = useTranslations('dash.devices')
	const tGroups = useTranslations('dash.groups')
	const { devices, enforced, groups, limit, pool } = Route.useLoaderData()
	const [showRevoked, setShowRevoked] = useState(false)
	const [selected, setSelected] = useState(new Set<string>())
	// Revoked devices don't hold a slot — must match createDevice's count.
	const activeDevices = devices.filter(d => !d.revoked)
	const active = activeDevices.length
	// A revoked or reloaded-away device drops out of the selection here.
	const selectedIds = activeDevices.filter(d => selected.has(d.id)).map(d => d.id)
	function updateSelection(ids: string[], on: boolean) {
		const next = new Set(selected)
		for (const id of ids) {
			if (on) {
				next.add(id)
			} else {
				next.delete(id)
			}
		}
		setSelected(next)
	}
	// Null is no limit: an account is capped only once an admin sets one.
	const atCap = limit !== null && active >= limit
	// One group per device slot of a limited account.
	const groupsAtCap = limit !== null && groups.length >= limit
	// Same rule the collector APIs enforce (lib/device-limit.ts deviceWithinLimit):
	// slots go to the oldest devices, the newest overflow is parked — still
	// listed and still revivable, just not accepting data until it fits.
	const parked = new Set(
		activeDevices
			.toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
			.slice(limit ?? activeDevices.length)
			.map(d => d.id),
	)
	const groupOptions = groups.map(g => ({ id: g.id, name: g.name }))
	// With one Claude account the line would repeat the same address on every row.
	const multiAccount = new Set(activeDevices.map(d => d.accountLabel)).size > 1
	// Revoked devices are hidden until asked for, and sink below the live ones.
	const ordered = showRevoked ? devices.toSorted((a, b) => Number(a.revoked) - Number(b.revoked)) : activeDevices
	// One section per group (empty ones included), then anything still ungrouped.
	const sections = [
		...groups.map(g => ({ group: g, items: ordered.filter(d => d.groupId === g.id), key: g.id })),
		{ group: null, items: ordered.filter(d => !groups.some(g => g.id === d.groupId)), key: 'ungrouped' },
	].filter(s => s.group || s.items.length > 0)

	if (devices.length === 0 && groups.length === 0) {
		return (
			<EmptyStateRoot>
				<EmptyStateIcon>
					<IconDevices />
				</EmptyStateIcon>
				<EmptyStateBody>
					<EmptyStateTitle>{t('emptyTitle')}</EmptyStateTitle>
					<EmptyStateDescription>{t('emptyDescription')}</EmptyStateDescription>
				</EmptyStateBody>
				<EmptyStateActions className='flex-col items-center'>
					<AddDeviceForm groups={groupOptions} atCap={atCap} />
					<p className='text-xs text-secondary'>{t('emptyHint')}</p>
				</EmptyStateActions>
			</EmptyStateRoot>
		)
	}

	return (
		<>
			<AutoRefresh />
			<div className='flex flex-wrap items-center justify-between gap-3'>
				<p className='text-sm text-secondary'>
					<span className='text-foreground tabular-nums'>
						{limit === null ? active : t('count', { active, limit })}
					</span>{' '}
					{t('slots', { count: active })} · <span className='tabular-nums'>{groups.length}</span>{' '}
					{tGroups('slots', {
						pct: formatPctNumber(sumSlices(groups)),
					})}
					{atCap && <span className='text-warning'>{t('atCap')}</span>}
					{groupsAtCap && !atCap && <span className='text-warning'>{tGroups('atCap')}</span>}
					{enforced && <span className='text-warning'>{tGroups('enforced')}</span>}
				</p>
				<div className='flex flex-wrap items-center gap-2'>
					{devices.length > active && (
						<Button variant='ghost' size='sm' onClick={() => setShowRevoked(!showRevoked)}>
							{t(showRevoked ? 'hideRevoked' : 'showRevoked', { count: devices.length - active })}
						</Button>
					)}
					<GroupFormDialog atCap={groupsAtCap} enforced={enforced} />
					<AddDeviceForm groups={groupOptions} atCap={atCap} />
				</div>
			</div>

			<div className={cn(PANEL, 'overflow-x-auto')}>
				{/* Below md each row wraps like a card instead of scrolling sideways. */}
				<table className='w-full text-sm max-md:block'>
					{sections.map(({ group: g, items, key }) => {
						const selectable = items.filter(d => !d.revoked).map(d => d.id)
						const picked = selectable.filter(id => selected.has(id)).length
						return (
							<tbody key={key} className='border-t border-border first:border-t-0 max-md:block'>
								<tr className='bg-surface-muted/60 max-md:flex max-md:items-center'>
									<td className='w-10 py-2.5 pl-5 align-middle max-md:w-12 max-md:shrink-0'>
										<Checkbox
											aria-label={t('selectGroup', { name: g?.name ?? t('ungrouped') })}
											checked={picked > 0 && picked === selectable.length}
											indeterminate={picked > 0 && picked < selectable.length}
											disabled={selectable.length === 0}
											onCheckedChange={on => updateSelection(selectable, on)}
										/>
									</td>
									<td colSpan={5} className='py-2.5 pr-5 pl-3 max-md:flex-1'>
										<div className='flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1'>
											<h2 className='flex items-center gap-2 text-sm font-medium'>
												<span
													className='size-2 rounded-full'
													style={{ backgroundColor: g?.color ?? 'var(--text-muted)' }}
													aria-hidden
												/>
												{g?.name ?? t('ungrouped')}
											</h2>
											<span className='text-xs text-secondary'>
												{/* Counts active devices only, like the page header — revoked
                  ones don't hold a slot, and are hidden unless asked for. */}
												{[
													t('active', { count: selectable.length }),
													g?.watchOnly && tGroups('watchOnly'),
													g &&
														!g.watchOnly &&
														tGroups('share', { pct: formatPctNumber(g.slicePct) }),
													g?.sessionCostLimitUsd != null &&
														tGroups('costLimitChip', {
															limit: formatUsd(g.sessionCostLimitUsd),
															window: '5h',
														}),
													g?.weeklyCostLimitUsd != null &&
														tGroups('costLimitChip', {
															limit: formatUsd(g.weeklyCostLimitUsd),
															window: tGroups('blocksWeekly'),
														}),
													(g?.blockOnSessionLimit || g?.blockOnWeeklyLimit) &&
														tGroups('blocksAt', {
															windows: [
																g.blockOnSessionLimit && tGroups('blocksSession'),
																g.blockOnWeeklyLimit && tGroups('blocksWeekly'),
															]
																.filter(Boolean)
																.join(' + '),
														}),
												]
													.filter(Boolean)
													.join(' · ')}
											</span>
											{g && (
												<div className='ml-auto flex gap-1'>
													<GroupFormDialog
														group={{
															blockOnSessionLimit: g.blockOnSessionLimit,
															blockOnWeeklyLimit: g.blockOnWeeklyLimit,
															color: g.color,
															id: g.id,
															name: g.name,
															slicePct: g.slicePct,
															sessionCostLimitUsd: g.sessionCostLimitUsd,
															weeklyCostLimitUsd: g.weeklyCostLimitUsd,
															watchOnly: g.watchOnly,
														}}
														enforced={enforced}
													/>
													<ConfirmAction
														action={deleteGroup}
														id={g.id}
														title={tGroups('deleteTitle', { name: g.name })}
														description={tGroups('deleteDescription')}
														confirmLabel={tGroups('delete')}
														successMessage={tGroups('deleted', { name: g.name })}
													>
														<IconTrash />
														{tGroups('delete')}
													</ConfirmAction>
												</div>
											)}
										</div>
									</td>
								</tr>
								{items.length === 0 && (
									<tr className='border-t border-border-subtle'>
										<td colSpan={6} className='px-5 py-4 text-secondary'>
											{t('noneInGroup')}
										</td>
									</tr>
								)}
								{items.map(d => (
									<tr
										key={d.id}
										className='border-t border-border-subtle max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-y-2 max-md:pb-3'
									>
										<td className='py-3 pl-5 align-middle max-md:w-12 max-md:shrink-0'>
											{!d.revoked && (
												<Checkbox
													aria-label={t('select', { name: d.name })}
													checked={selected.has(d.id)}
													onCheckedChange={on => updateSelection([d.id], on)}
												/>
											)}
										</td>
										<td className='w-full min-w-56 py-3 pr-4 pl-3 max-md:w-[calc(100%-3rem)] max-md:min-w-0'>
											<div className='flex flex-wrap items-center gap-2'>
												<span className='font-medium'>{d.name}</span>
												{d.os && <Badge size='sm'>{OS_LABEL[d.os] ?? d.os}</Badge>}
												{d.revoked && (
													<Badge tone='danger' size='sm'>
														{t('revoked')}
													</Badge>
												)}
												{parked.has(d.id) && (
													<Badge tone='danger' size='sm'>
														{t('overLimit')}
													</Badge>
												)}
											</div>
											<p className='mt-0.5 text-xs text-secondary'>
												{d.hostname ? `${d.hostname} · ` : ''}
												{t('token', { prefix: d.tokenPrefix })}
												{d.collectorVersion ? ` · v${d.collectorVersion}` : ''}
											</p>
											{multiAccount && d.accountLabel && (
												<p className='mt-0.5 text-xs'>
													{t('signedInto', { account: d.accountLabel })}
												</p>
											)}
										</td>
										{/* Never seen means the installer hasn't run yet on that
                      machine — worth spotting from across the list. */}
										<td
											className={cn(
												'py-3 pr-4 text-right whitespace-nowrap max-md:py-0 max-md:pl-12',
												d.lastSeenAt ? 'text-secondary' : 'text-warning',
											)}
										>
											<RelativeTime date={d.lastSeenAt} />
										</td>
										<td className='space-y-1.5 py-3 pr-4 max-md:py-0'>
											{!d.revoked && (
												<DeviceBlockingToggle
													deviceId={d.id}
													deviceName={d.name}
													enabled={d.blockingEnabled}
													disabled={
														enforced && !groups.some(g => g.id === d.groupId && g.watchOnly)
													}
												/>
											)}
											{!d.revoked && pool && (
												<DevicePoolToggle
													deviceId={d.id}
													deviceName={d.name}
													enabled={d.poolEnabled}
												/>
											)}
										</td>
										<td className='min-w-52 py-3 pr-4 max-md:py-0 max-md:pl-12'>
											{!d.revoked && (
												<DeviceNotifySelect
													deviceId={d.id}
													deviceName={d.name}
													mode={d.notifyMode}
												/>
											)}
										</td>
										<td className='py-3 pr-5 text-right max-md:py-0'>
											{!d.revoked && <RevokeDeviceButton id={d.id} name={d.name} />}
										</td>
									</tr>
								))}
							</tbody>
						)
					})}
				</table>
			</div>
			<DeviceBulkBar
				ids={selectedIds}
				groups={groupOptions}
				enforced={enforced}
				onClear={() => setSelected(new Set())}
			/>
		</>
	)
}

const HOUR_MS = 60 * 60 * 1000

/** Who reports and who is silent, per group, without device settings. */
function ViewerFleet() {
	const t = useTranslations('dash.devices')
	const { devices, groups } = Route.useLoaderData()
	const active = devices.filter(d => !d.revoked)
	// When the loader last ran: AutoRefresh moves it every 10 s, and render stays pure.
	const now = Route.useMatch({ select: m => m.updatedAt })
	const recent = active.filter(d => d.lastSeenAt && now - d.lastSeenAt.getTime() < HOUR_MS).length
	const sections = [
		...groups.map(g => ({
			key: g.id,
			name: g.name,
			color: g.color,
			items: active.filter(d => d.groupId === g.id),
		})),
		{
			key: 'ungrouped',
			name: t('ungrouped'),
			color: 'var(--text-muted)',
			items: active.filter(d => !groups.some(g => g.id === d.groupId)),
		},
	].filter(s => s.items.length > 0)

	return (
		<>
			<AutoRefresh />
			<p className='text-sm text-secondary'>{t('viewerSummary', { count: active.length, recent })}</p>
			{sections.map(s => (
				<section key={s.key}>
					<h2 className='mb-2.5 flex items-center gap-2 text-sm font-medium'>
						<span className='size-2 rounded-full' style={{ backgroundColor: s.color }} aria-hidden />
						{s.name}
					</h2>
					<ul className='grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4'>
						{s.items.map(d => (
							<li key={d.id} className={cn(PANEL, 'p-4')}>
								<span className='flex items-center gap-2 text-sm font-medium'>
									<span
										className={`size-2 shrink-0 rounded-full ${statusDot(d.lastSeenAt, now)}`}
										aria-hidden
									/>
									<span className='truncate'>{d.name}</span>
								</span>
								<p className='mt-1.5 text-xs text-secondary'>
									{d.os ? `${OS_LABEL[d.os] ?? d.os} · ` : ''}
									<RelativeTime date={d.lastSeenAt} />
								</p>
							</li>
						))}
					</ul>
				</section>
			))}
		</>
	)
}

function statusDot(lastSeenAt: Date | null, now: number) {
	if (!lastSeenAt) {
		return 'bg-warning'
	}
	return now - lastSeenAt.getTime() < HOUR_MS ? 'bg-success' : 'bg-secondary'
}

/** What the groups that hold a slice were given, in percent of the limit; it may pass 100. */
function sumSlices(groups: { slicePct: number; watchOnly: boolean }[]) {
	let total = 0
	for (const g of groups) {
		if (!g.watchOnly) {
			total += g.slicePct
		}
	}
	return total
}
