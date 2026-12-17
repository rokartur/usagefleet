import { useEffect, useRef, useState } from 'react'
import { DropdownMenuPanel, DropdownMenuRoot, DropdownMenuTrigger } from '@rokartur/ui/dropdown-menu'
import {
	SelectControl,
	SelectDescription,
	SelectLabel,
	SelectPopup,
	SelectRoot,
	SelectTrigger,
} from '@rokartur/ui/select'
import { SelectionToolbarClear, SelectionToolbarCount, SelectionToolbarRoot } from '@rokartur/ui/selection-toolbar'
import { Switch } from '@rokartur/ui/switch'
import { useToastStack } from '@rokartur/ui/toast-stack'
import { IconBan } from '@tabler/icons-react'
import { useRouter } from '@tanstack/react-router'
import { NOTIFY_MODES } from '@usagefleet/shared/notify-modes'
import type { NotifyMode } from '@usagefleet/shared/notify-modes'
import { useTranslations } from 'use-intl'
import { ActionForm } from '@/components/ActionForm'
import type { FormAction } from '@/components/ActionForm'
import { ConfirmAction } from '@/components/ConfirmAction'
import { assignDeviceGroup, revokeDevice, setDeviceBlocking, setDeviceNotifyMode, setDevicePool } from '@/lib/actions'
import { toastPromise } from '@/lib/toast'

/** Bulk edits on the checked rows: each pick posts the one-device action once per device. */
export function DeviceBulkBar({
	ids,
	groups,
	enforced,
	onClear,
}: {
	ids: string[]
	groups: { id: string; name: string }[]
	enforced: boolean
	onClear: () => void
}) {
	const t = useTranslations('dash.devices')
	const tActions = useTranslations('dash.actions')
	const router = useRouter()
	const toast = useToastStack()
	const count = ids.length

	async function applyToEach(action: FormAction, fields: Record<string, string>) {
		const posts = ids.map(deviceId => {
			const data = new FormData()
			data.set('deviceId', deviceId)
			for (const [key, value] of Object.entries(fields)) {
				data.set(key, value)
			}
			return action({ data })
		})
		try {
			await toastPromise(
				toast,
				Promise.all(posts).then(() => router.invalidate()),
				{
					error: { description: tActions('retry'), title: tActions('failedTitle') },
					loading: { title: t('updatingMany', { count }) },
					success: { title: t('updatedMany', { count }) },
				},
			)
			onClear()
		} catch {
			// The toast reports the error; the selection stays for a retry.
		}
	}

	return (
		<div className='pointer-events-none sticky bottom-4 z-10 flex justify-center'>
			<SelectionToolbarRoot count={count} onClear={onClear} className='pointer-events-auto'>
				<SelectionToolbarCount>{t('selected', { count })}</SelectionToolbarCount>
				<DropdownMenuRoot>
					<DropdownMenuTrigger label={t('moveTo')} />
					<DropdownMenuPanel
						items={groups.map(g => ({
							label: g.name,
							onSelect: () => applyToEach(assignDeviceGroup, { groupId: g.id }),
						}))}
					/>
				</DropdownMenuRoot>
				<DropdownMenuRoot>
					<DropdownMenuTrigger label={t('alerts')} />
					<DropdownMenuPanel
						items={NOTIFY_MODES.map(mode => ({
							label: t(`notify.${mode}`),
							onSelect: () => applyToEach(setDeviceNotifyMode, { notifyMode: mode }),
						}))}
					/>
				</DropdownMenuRoot>
				{/* Enforced blocking ignores the device switch outside watch-only groups; those rows keep their own. */}
				{!enforced && (
					<DropdownMenuRoot>
						<DropdownMenuTrigger label={t('blockingMany')} />
						<DropdownMenuPanel
							items={[
								// The server reads an absent `enabled` as off.
								{
									label: t('blockingOn'),
									onSelect: () => applyToEach(setDeviceBlocking, { enabled: 'on' }),
								},
								{ label: t('blockingOff'), onSelect: () => applyToEach(setDeviceBlocking, {}) },
							]}
						/>
					</DropdownMenuRoot>
				)}
				<ConfirmAction
					action={revokeDevice}
					id={ids}
					title={t('revokeManyTitle', { count })}
					description={t('revokeManyDescription')}
					confirmLabel={t('revoke')}
					successMessage={t('revokedMany', { count })}
				>
					<IconBan />
					{t('revoke')}
				</ConfirmAction>
				<SelectionToolbarClear aria-label={t('clearSelection')} />
			</SelectionToolbarRoot>
		</div>
	)
}

/** Per-device guard kill switch: off = `usagefleet guard` never refuses a
 *  prompt on this machine, even when its group's blocking switches are on. */
export function DeviceBlockingToggle(props: DeviceSwitchProps) {
	return (
		<DeviceSwitch
			{...props}
			action={setDeviceBlocking}
			keys={{ aria: 'blockingLabel', off: 'notBlocked', on: 'canBeBlocked', text: 'blocking' }}
		/>
	)
}

/** Per-device pool switch: off = this machine's token reports usage and cannot send a
 *  request through the account pool. Shown only on an account an admin gave a pool. */
export function DevicePoolToggle(props: DeviceSwitchProps) {
	return (
		<DeviceSwitch
			{...props}
			action={setDevicePool}
			keys={{ aria: 'poolLabel', off: 'poolDenied', on: 'poolAllowed', text: 'pool' }}
		/>
	)
}

interface DeviceSwitchProps {
	deviceId: string
	deviceName: string
	enabled: boolean
	disabled?: boolean
}

/** A device's on/off setting that saves on change. The server reads an absent `enabled` as off. */
function DeviceSwitch({
	deviceId,
	deviceName,
	enabled,
	disabled = false,
	action,
	keys,
}: DeviceSwitchProps & {
	action: typeof setDeviceBlocking
	keys: {
		aria: 'blockingLabel' | 'poolLabel'
		off: 'notBlocked' | 'poolDenied'
		on: 'canBeBlocked' | 'poolAllowed'
		text: 'blocking' | 'pool'
	}
}) {
	const t = useTranslations('dash.devices')
	const form = useRef<HTMLFormElement>(null)
	const [checked, setChecked] = useState(enabled)
	// A bulk edit or a refresh moved the value: adopt it, or the effect below posts the old one back.
	const [loaded, setLoaded] = useState(enabled)
	if (enabled !== loaded) {
		setLoaded(enabled)
		setChecked(enabled)
	}

	// Submit after the state lands in the hidden input.
	useEffect(() => {
		if (checked !== enabled) {
			form.current?.requestSubmit()
		}
	}, [checked, enabled])

	return (
		<ActionForm
			ref={form}
			action={action}
			loadingMessage={t('updating', { name: deviceName })}
			successMessage={t(checked ? keys.on : keys.off, { name: deviceName })}
			errorMessage={t('updateFailed', { name: deviceName })}
		>
			<input type='hidden' name='deviceId' value={deviceId} />
			{checked && <input type='hidden' name='enabled' value='on' />}
			{/* The switch carries its own accessible name; the text is a visual cue. */}
			{/* Spread to the cell's edges so two stacked switches line up under each other. */}
			<span className='flex items-center justify-between gap-1.5 text-xs text-secondary'>
				{t(keys.text)}
				<Switch
					checked={checked}
					onCheckedChange={setChecked}
					disabled={disabled}
					aria-label={t(keys.aria, { name: deviceName })}
				/>
			</span>
		</ActionForm>
	)
}

/** How often this machine's desktop alerts fire as a window fills. Saves on change,
 *  like the group select. */
export function DeviceNotifySelect({
	deviceId,
	deviceName,
	mode,
}: {
	deviceId: string
	deviceName: string
	mode: NotifyMode
}) {
	const t = useTranslations('dash.devices')
	const form = useRef<HTMLFormElement>(null)
	const [selected, setSelected] = useState(mode)
	// Same as the blocking toggle: adopt a value changed elsewhere.
	const [loaded, setLoaded] = useState(mode)
	if (mode !== loaded) {
		setLoaded(mode)
		setSelected(mode)
	}

	// Submit once the pick has landed in the select's hidden input.
	useEffect(() => {
		if (selected !== mode) {
			form.current?.requestSubmit()
		}
	}, [selected, mode])

	return (
		<ActionForm
			ref={form}
			action={setDeviceNotifyMode}
			loadingMessage={t('updating', { name: deviceName })}
			successMessage={t('notifySet', { name: deviceName, mode: t(`notify.${selected}`) })}
			errorMessage={t('updateFailed', { name: deviceName })}
		>
			<input type='hidden' name='deviceId' value={deviceId} />
			<div className='[&_label]:sr-only'>
				<SelectRoot
					label={t('notifyLabel', { name: deviceName })}
					value={selected}
					onValueChange={next => setSelected(next as NotifyMode)}
					options={NOTIFY_MODES.map(m => ({ label: t(`notify.${m}`), value: m }))}
				>
					<SelectLabel />
					<SelectControl name='notifyMode'>
						<SelectTrigger />
						<SelectPopup />
					</SelectControl>
					<SelectDescription />
				</SelectRoot>
			</div>
		</ActionForm>
	)
}

/** The only exit for a device: revoking is one-way and rows are never deleted. */
export function RevokeDeviceButton({ id, name }: { id: string; name: string }) {
	const t = useTranslations('dash.devices')
	return (
		<ConfirmAction
			action={revokeDevice}
			id={id}
			title={t('revokeTitle', { name })}
			description={t('revokeDescription')}
			confirmLabel={t('revoke')}
			successMessage={t('revokedDevice', { name })}
		>
			<IconBan />
			{t('revoke')}
		</ConfirmAction>
	)
}
