import { useState } from 'react'
import { AccordionList, AccordionRoot } from '@rokartur/ui/accordion'
import { Button } from '@rokartur/ui/button'
import { CopyButton } from '@rokartur/ui/copy-button'
import { Dialog, DialogBody, DialogClose, DialogHeader, DialogPopup, DialogTrigger } from '@rokartur/ui/dialog'
import { Input } from '@rokartur/ui/input'
import {
	SelectControl,
	SelectDescription,
	SelectLabel,
	SelectPopup,
	SelectRoot,
	SelectTrigger,
} from '@rokartur/ui/select'
import { useToastStack } from '@rokartur/ui/toast-stack'
import { IconPlus } from '@tabler/icons-react'
import { useRouter } from '@tanstack/react-router'
import { useTranslations } from 'use-intl'
import { InstallCommand } from '@/components/InstallCommand'
import { createDevice } from '@/lib/actions'
import { toastPromise } from '@/lib/toast'

/** The one-time token step. The plaintext token is never retrievable again, so
 *  what the user copies is the install command with the token already in it —
 *  the raw token stays available underneath for manual setups. */
function TokenReveal({ token, deviceName }: { token: string; deviceName: string }) {
	const t = useTranslations('dash.devices')
	return (
		<div className='flex flex-col gap-5'>
			<div className='flex flex-col gap-2'>
				<p className='font-medium'>{t('tokenStep1', { name: deviceName })}</p>
				<InstallCommand token={token} />
				<p className='text-secondary'>{t('tokenStep1Hint')}</p>
			</div>

			<div className='flex flex-col gap-2'>
				<p className='font-medium'>{t('tokenStep2')}</p>
				<code className='rounded-control border border-border-subtle bg-control-surface p-3 font-mono text-xs'>
					usagefleet status
				</code>
				<p className='text-secondary'>{t('tokenStep2Hint')}</p>
			</div>

			<p className='text-secondary'>{t('tokenMultiAccount')}</p>

			<AccordionRoot>
				<AccordionList
					items={[
						{
							title: t('tokenRaw'),
							content: (
								<div className='flex items-start gap-2'>
									<code className='min-w-0 flex-1 rounded-control border border-border-subtle bg-control-surface p-3 font-mono text-xs break-all'>
										{token}
									</code>
									<CopyButton value={token} label={t('copyToken')} />
								</div>
							),
						},
					]}
				/>
			</AccordionRoot>
		</div>
	)
}

export function AddDeviceForm({ groups, atCap }: { groups: { id: string; name: string }[]; atCap: boolean }) {
	const t = useTranslations('dash.devices')
	const tActions = useTranslations('dash.actions')
	const toast = useToastStack()
	const [open, setOpen] = useState(false)
	const router = useRouter()
	const [name, setName] = useState('')
	// Default to the first group so a new device is never left ungrouped.
	const [groupId, setGroupId] = useState(groups[0]?.id ?? '')
	// Kept together so the token step can still name the device after the form
	// input is cleared.
	const [created, setCreated] = useState<{
		token: string
		name: string
	} | null>(null)
	const [loading, setLoading] = useState(false)
	const [error, setError] = useState<string>()

	async function onSubmit(e: React.FormEvent) {
		e.preventDefault()
		setLoading(true)
		setError(undefined)
		try {
			const res = await toastPromise(toast, createDevice({ data: { groupId: groupId || null, name } }), {
				error: { description: tActions('retry'), title: t('createFailed') },
				loading: { title: t('creatingToast') },
				success: { title: t('created') },
			})
			setCreated({ name, token: res.token })
			setName('')
			// Refetch the device list so the new row (and the updated cap counter)
			// show up behind the dialog.
			await router.invalidate()
		} catch {
			setError(t('createFailedRetry'))
		} finally {
			setLoading(false)
		}
	}

	return (
		<Dialog
			open={open}
			onOpenChange={next => {
				setOpen(next)
				if (!next) {
					setCreated(null)
					setError(undefined)
				}
			}}
		>
			<DialogTrigger render={<Button disabled={atCap} />}>
				<IconPlus size={16} />
				{t('addDevice')}
			</DialogTrigger>
			<DialogPopup>
				<DialogHeader
					title={created ? t('registered', { name: created.name }) : t('addDevice')}
					description={created ? t('registeredHint') : t('dialogDescription')}
				/>
				<DialogBody>
					{created ? (
						<>
							<TokenReveal token={created.token} deviceName={created.name} />
							<div className='mt-6 flex justify-end'>
								<DialogClose render={<Button variant='secondary' />}>{t('done')}</DialogClose>
							</div>
						</>
					) : (
						<form onSubmit={onSubmit} className='grid gap-5'>
							<Input
								label={t('name')}
								required
								value={name}
								onChange={e => setName(e.target.value)}
								placeholder={t('namePlaceholder')}
								description={t('nameDescription')}
								error={error}
							/>
							{/* With no groups yet the server creates a default one, so there is nothing to pick. */}
							{groups.length > 0 ? (
								<SelectRoot
									label={t('group')}
									description={t('groupDescription')}
									value={groupId}
									onValueChange={setGroupId}
									options={groups.map(g => ({ label: g.name, value: g.id }))}
								>
									<SelectLabel />
									<SelectControl>
										<SelectTrigger />
										<SelectPopup />
									</SelectControl>
									<SelectDescription />
								</SelectRoot>
							) : (
								<p className='text-secondary'>{t('groupFallback')}</p>
							)}
							<div className='flex justify-end gap-2'>
								<DialogClose render={<Button variant='secondary' type='button' />}>
									{t('cancel')}
								</DialogClose>
								<Button type='submit' loading={loading}>
									{t('create')}
								</Button>
							</div>
						</form>
					)}
				</DialogBody>
			</DialogPopup>
		</Dialog>
	)
}
