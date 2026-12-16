import { useState, useTransition } from 'react'
import { Button } from '@rokartur/ui/button'
import { Checkbox } from '@rokartur/ui/checkbox'
import {
	ColorPickerArea,
	ColorPickerBody,
	ColorPickerField,
	ColorPickerHeader,
	ColorPickerHue,
	ColorPickerPanel,
	ColorPickerRoot,
	ColorPickerTrigger,
} from '@rokartur/ui/color-picker'
import { Dialog, DialogBody, DialogClose, DialogHeader, DialogPopup, DialogTrigger } from '@rokartur/ui/dialog'
import { Input } from '@rokartur/ui/input'
import {
	NumberFieldControl,
	NumberFieldDescription,
	NumberFieldHeader,
	NumberFieldRoot,
	NumberFieldStatus,
} from '@rokartur/ui/number-field'
import { useToastStack } from '@rokartur/ui/toast-stack'
import { IconPencil, IconPlus } from '@tabler/icons-react'
import { useRouter } from '@tanstack/react-router'
import { cn } from 'cn'
import { useLocale, useTranslations } from 'use-intl'
import { createGroup, updateGroup } from '@/lib/actions'
import { GROUP_COLORS, randomGroupColor } from '@/lib/group-colors'
import { toastPromise } from '@/lib/toast'

function ColorField({ selected }: { selected?: string }) {
	const t = useTranslations('dash.groups')
	const [color, setColor] = useState(() => selected ?? randomGroupColor())
	const preset = GROUP_COLORS.find(c => c.hex === color.toLowerCase())

	return (
		<fieldset aria-label={t('color')} className='grid min-w-0 gap-3'>
			{!preset && <input type='hidden' name='color' value={color} />}
			<ColorPickerRoot
				label={t('color')}
				value={color}
				onValueChange={hex => {
					// Typed colors may include alpha, but groups store only #RRGGBB.
					setColor(hex.slice(0, 7).toLowerCase())
				}}
			>
				<ColorPickerTrigger />
				<ColorPickerPanel>
					<ColorPickerHeader />
					<ColorPickerBody>
						<ColorPickerArea />
						<ColorPickerHue />
						<ColorPickerField />
					</ColorPickerBody>
				</ColorPickerPanel>
			</ColorPickerRoot>
			<div className='flex flex-wrap gap-2'>
				{GROUP_COLORS.map(c => (
					<label key={c.hex} className='cursor-pointer'>
						<input
							type='radio'
							name='color'
							value={c.hex}
							checked={c === preset}
							onChange={() => setColor(c.hex)}
							aria-label={t(`color${c.name}`)}
							className='peer sr-only'
						/>
						<span
							style={{ backgroundColor: c.hex }}
							className={cn(
								'block size-6 rounded-full ring-offset-2 ring-offset-background',
								'peer-checked:ring-2 peer-checked:ring-foreground',
								'peer-focus-visible:ring-2 peer-focus-visible:ring-accent-strong',
							)}
						/>
					</label>
				))}
			</div>
			<p className='text-sm text-secondary'>{t('colorDescription')}</p>
		</fieldset>
	)
}

/** Create (no `group`) or edit (with `group`) — one dialog, since the fields
 *  and the server-action shape are identical. */
export function GroupFormDialog({
	group,
	atCap = false,
	enforced = false,
}: {
	group?: {
		id: string
		name: string
		color: string
		blockOnSessionLimit: boolean
		blockOnWeeklyLimit: boolean
		slicePct: number
		sessionCostLimitUsd: number | null
		weeklyCostLimitUsd: number | null
		watchOnly: boolean
	}
	atCap?: boolean
	/** An admin enforced blocking on this account: the switches, share, cost limits and watch-only read enforced and stay locked. */
	enforced?: boolean
}) {
	const t = useTranslations('dash.groups')
	const tActions = useTranslations('dash.actions')
	const locale = useLocale()
	const toast = useToastStack()
	const [open, setOpen] = useState(false)
	const router = useRouter()
	const [pending, startTransition] = useTransition()
	const [slicePct, setSlicePct] = useState(group?.slicePct ?? 100)
	const editing = group != null

	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger
				render={
					<Button
						variant={editing ? 'ghost' : 'secondary'}
						size={editing ? 'sm' : 'md'}
						disabled={!editing && atCap}
					/>
				}
			>
				{editing ? <IconPencil size={16} /> : <IconPlus size={16} />}
				{t(editing ? 'edit' : 'newTitle')}
			</DialogTrigger>
			<DialogPopup>
				<DialogHeader title={t(editing ? 'editTitle' : 'newTitle')} description={t('dialogDescription')} />
				<DialogBody>
					<form
						className='grid gap-5'
						onSubmit={event => {
							event.preventDefault()
							const formData = new FormData(event.currentTarget)
							startTransition(async () => {
								try {
									const submit = editing ? updateGroup : createGroup
									await toastPromise(
										toast,
										submit({ data: formData }).then(() => router.invalidate()),
										{
											error: {
												description: tActions('retry'),
												title: t(editing ? 'updateFailed' : 'createFailed'),
											},
											loading: {
												title: t(editing ? 'savingGroup' : 'creating'),
											},
											success: {
												title: t(editing ? 'updated' : 'created'),
											},
										},
									)
									setOpen(false)
								} catch {
									// The toast reports the error; keep the dialog open for retry.
								}
							})
						}}
					>
						{editing && <input type='hidden' name='id' value={group.id} />}
						<Input
							label={t('name')}
							name='name'
							required
							maxLength={60}
							defaultValue={group?.name}
							placeholder={t('namePlaceholder')}
						/>
						<ColorField selected={group?.color} />
						{enforced && <p className='text-sm text-warning'>{t('enforcedHint')}</p>}
						<div>
							<NumberFieldRoot
								label={t('slicePct')}
								description={t('slicePctDescription')}
								value={slicePct}
								onValueChange={setSlicePct}
								min={1}
								max={100}
								suffix='%'
								formatOptions={{ maximumFractionDigits: 1 }}
								locale={locale}
								disabled={enforced}
							>
								<NumberFieldHeader />
								<NumberFieldControl />
								<NumberFieldDescription />
								<NumberFieldStatus />
							</NumberFieldRoot>
							<input type='hidden' name='slicePct' value={slicePct} />
						</div>
						<fieldset className='grid gap-2'>
							<legend className='mb-2 text-sm font-medium'>{t('costLimits')}</legend>
							<div className='grid grid-cols-2 gap-3'>
								<Input
									label={t('costLimitSession')}
									name='sessionCostLimitUsd'
									type='number'
									inputMode='decimal'
									min={0.01}
									max={1_000_000}
									step={0.01}
									defaultValue={group?.sessionCostLimitUsd ?? ''}
									placeholder={t('costLimitNone')}
									disabled={enforced}
								/>
								<Input
									label={t('costLimitWeekly')}
									name='weeklyCostLimitUsd'
									type='number'
									inputMode='decimal'
									min={0.01}
									max={1_000_000}
									step={0.01}
									defaultValue={group?.weeklyCostLimitUsd ?? ''}
									placeholder={t('costLimitNone')}
									disabled={enforced}
								/>
							</div>
							<p className='text-sm text-secondary'>{t('costLimitsDescription')}</p>
						</fieldset>
						<Checkbox
							name='watchOnly'
							label={t('watchOnly')}
							description={t('watchOnlyDescription')}
							defaultChecked={group?.watchOnly}
							disabled={enforced}
						/>
						<fieldset className='grid gap-3'>
							<legend className='mb-2 text-sm font-medium'>{t('blocking')}</legend>
							<Checkbox
								name='blockOnSessionLimit'
								label={t('blockSession')}
								description={t('blockSessionDescription')}
								defaultChecked={enforced || group?.blockOnSessionLimit}
								disabled={enforced}
							/>
							<Checkbox
								name='blockOnWeeklyLimit'
								label={t('blockWeekly')}
								description={t('blockWeeklyDescription')}
								defaultChecked={enforced || group?.blockOnWeeklyLimit}
								disabled={enforced}
							/>
							<p className='text-sm text-secondary'>
								{t.rich('blockingHint', { cmd: chunks => <code>{chunks}</code> })}
							</p>
						</fieldset>
						<div className='flex justify-end gap-2'>
							<DialogClose render={<Button variant='secondary' type='button' />}>
								{t('cancel')}
							</DialogClose>
							<Button type='submit' loading={pending}>
								{t(editing ? 'save' : 'create')}
							</Button>
						</div>
					</form>
				</DialogBody>
			</DialogPopup>
		</Dialog>
	)
}
