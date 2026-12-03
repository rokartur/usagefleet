import { useState } from 'react'
import { Badge } from '@rokartur/ui/badge'
import { Button } from '@rokartur/ui/button'
import {
	EmptyStateActions,
	EmptyStateBody,
	EmptyStateDescription,
	EmptyStateIcon,
	EmptyStateRoot,
	EmptyStateTitle,
} from '@rokartur/ui/empty-state'
import { IconDevices, IconTrash } from '@tabler/icons-react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { useTranslations } from 'use-intl'
import { AddDeviceForm } from '@/components/AddDeviceForm'
import { AutoRefresh } from '@/components/AutoRefresh'
import { ConfirmAction } from '@/components/ConfirmAction'
import {
	DeviceBlockingToggle,
	DeviceGroupSelect,
	DeviceNotifySelect,
	RevokeDeviceButton,
} from '@/components/devices/DeviceActions'
import { GroupFormDialog } from '@/components/groups/GroupFormDialog'
import { RelativeTime } from '@/components/RelativeTime'
import { deleteGroup } from '@/lib/actions'
import { accountPlan } from '@/lib/billing'
import {
	backfillUngroupedDevices,
	enforceGroup,
	ensureSettings,
	listDevices,
	listGroups,
	loadDevicesWithAccounts,
	slottedGroups,
} from '@/lib/data'
import { OS_LABEL } from '@/lib/format'
import { planLabel } from '@/lib/plans'
import { requireUser } from '@/lib/session'

const fleetData = createServerFn().handler(async () => {
	const user = await requireUser()
	// Enforce the "every device is grouped" invariant before listing.
	await backfillUngroupedDevices(user.id)
	const [devices, storedGroups, plan, settings, slotDevices] = await Promise.all([
		listDevices(user.id),
		listGroups(user.id),
		accountPlan(user.id),
		ensureSettings(user.id),
		loadDevicesWithAccounts(user.id),
	])
	// An admin enforced blocking: show every group and device the way the split and GET /api/v1/limits read them.
	const enforced = settings.enforcedBlocking
	const groups = enforced ? storedGroups.map(g => enforceGroup(g)) : storedGroups
	// Groups with a live device on an account split that account by weight. Stated
	// only when every account splits the same way, otherwise the dashboard names the
	// slice per account and one number here would contradict it.
	const accounts = new Set(slotDevices.filter(d => !d.revoked).flatMap(d => d.accountIds))
	const shares = new Set<number>()
	for (const account of accounts) {
		const onAccount = slotDevices.filter(d => d.accountIds.includes(account))
		const slotted = slottedGroups(onAccount, groups)
		shares.add(groups.filter(g => slotted.has(g.id)).reduce((parts, g) => parts + g.sliceWeight, 0))
	}
	return {
		devices: enforced
			? devices.map(d => ({
					...d,
					blockingEnabled: d.blockingEnabled || !groups.some(g => g.id === d.groupId && g.watchOnly),
				}))
			: devices,
		enforced,
		groups,
		plan,
		sliceShare: shares.size <= 1 ? Math.max(1, ...shares) : null,
	}
})

export const Route = createFileRoute('/_dash/fleet')({
	loader: () => fleetData(),
	component: FleetPage,
})

/** Groups and their devices on one page: a group is a heading with its
 *  settings, its devices are the rows under it. */
function FleetPage() {
	const t = useTranslations('dash.devices')
	const tGroups = useTranslations('dash.groups')
	const { devices, enforced, groups, plan, sliceShare } = Route.useLoaderData()
	const [showRevoked, setShowRevoked] = useState(false)
	// Revoked devices don't hold a slot — must match createDevice's count.
	const activeDevices = devices.filter(d => !d.revoked)
	const active = activeDevices.length
	const atCap = active >= plan.deviceLimit
	// One group per device slot the plan pays for.
	const groupsAtCap = groups.length >= plan.deviceLimit
	// Same rule the collector APIs enforce (lib/billing.ts deviceWithinPlan):
	// slots go to the oldest devices, the newest overflow is parked — still
	// listed and still revivable, just not accepting data until you upgrade.
	const parked = new Set(
		[...activeDevices]
			.toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
			.slice(plan.deviceLimit)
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
						{t('count', { active, limit: plan.deviceLimit })}
					</span>{' '}
					{t('slots', { count: active, plan: planLabel(plan.plan) })} ·{' '}
					<span className='tabular-nums'>{groups.length}</span>{' '}
					{sliceShare === null ? tGroups('slotsPerAccount') : tGroups('slots', { share: sliceShare })}
					{atCap && (
						<span className='text-warning'>
							{t.rich('atCap', {
								upgrade: chunks => (
									<Link to='/account' className='underline underline-offset-2'>
										{chunks}
									</Link>
								),
							})}
						</span>
					)}
					{groupsAtCap && !atCap && <span className='text-warning'>{tGroups('atCap')}</span>}
					{enforced && <span className='text-warning'>{tGroups('enforced')}</span>}
				</p>
				<div className='flex items-center gap-2'>
					{devices.length > active && (
						<Button variant='ghost' size='sm' onClick={() => setShowRevoked(!showRevoked)}>
							{t(showRevoked ? 'hideRevoked' : 'showRevoked', { count: devices.length - active })}
						</Button>
					)}
					<GroupFormDialog atCap={groupsAtCap} enforced={enforced} />
					<AddDeviceForm groups={groupOptions} atCap={atCap} />
				</div>
			</div>

			{sections.map(({ group: g, items, key }) => (
				<section key={key} className='rounded-(--radius-surface) border bg-surface p-6'>
					<div className='flex flex-wrap items-center gap-x-3 gap-y-1'>
						<h2 className='flex items-center gap-2 text-sm font-medium'>
							<span
								className='size-2 rounded-full'
								style={{ backgroundColor: g?.color ?? '#94a3b8' }}
								aria-hidden
							/>
							{g?.name ?? t('ungrouped')}
						</h2>
						<span className='text-xs text-secondary'>
							{/* Counts active devices only, like the page header — revoked
                  ones don't hold a slot, and are hidden unless asked for. */}
							{[
								t('active', { count: items.filter(d => !d.revoked).length }),
								g?.watchOnly && tGroups('watchOnly'),
								g &&
									!g.watchOnly &&
									g.sliceWeight !== 1 &&
									tGroups('weight', { weight: g.sliceWeight }),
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
										sliceWeight: g.sliceWeight,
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
					{items.length === 0 ? (
						<p className='mt-3 text-sm text-secondary'>{t('noneInGroup')}</p>
					) : (
						<ul className='mt-3'>
							{items.map(d => (
								<li
									key={d.id}
									className='flex flex-wrap items-center gap-x-4 gap-y-2 border-t py-3.5 last:pb-0'
								>
									<div className='min-w-40 flex-1'>
										<div className='flex flex-wrap items-center gap-2'>
											<span className='text-sm font-medium'>{d.name}</span>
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
									</div>
									{/* Never seen means the installer hasn't run yet on that
                      machine — worth spotting from across the list. */}
									<span className={d.lastSeenAt ? 'text-sm text-secondary' : 'text-sm text-warning'}>
										<RelativeTime date={d.lastSeenAt} />
									</span>
									{!d.revoked && (
										<DeviceBlockingToggle
											deviceId={d.id}
											deviceName={d.name}
											enabled={d.blockingEnabled}
											disabled={enforced && !groups.some(g => g.id === d.groupId && g.watchOnly)}
										/>
									)}
									{!d.revoked && (
										<DeviceNotifySelect deviceId={d.id} deviceName={d.name} mode={d.notifyMode} />
									)}
									<DeviceGroupSelect
										deviceId={d.id}
										deviceName={d.name}
										groupId={d.groupId}
										groups={groupOptions}
									/>
									{!d.revoked && <RevokeDeviceButton id={d.id} name={d.name} />}
								</li>
							))}
						</ul>
					)}
				</section>
			))}
		</>
	)
}
