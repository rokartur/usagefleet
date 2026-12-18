import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Badge } from '@rokartur/ui/badge'
import { Button } from '@rokartur/ui/button'
import { Checkbox } from '@rokartur/ui/checkbox'
import { Dialog, DialogBody, DialogClose, DialogHeader, DialogPopup, DialogTrigger } from '@rokartur/ui/dialog'
import { Input } from '@rokartur/ui/input'
import {
	SortableDataTableBody,
	SortableDataTableHeader,
	SortableDataTableRoot,
	SortableDataTableRow,
	SortableDataTableTable,
} from '@rokartur/ui/sortable-data-table'
import { Switch } from '@rokartur/ui/switch'
import { IconChevronRight, IconPlus } from '@tabler/icons-react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { useTranslations } from 'use-intl'
import { ActionForm } from '@/components/ActionForm'
import type { FormAction } from '@/components/ActionForm'
import { RelativeTime } from '@/components/RelativeTime'
import { api, formAction, unwrap } from '@/lib/api'
import { buttonClassName } from '@/lib/link-button'

const setDeviceLimit = formAction('/api/web/admin/device-limit')
const createUser = formAction('/api/web/admin/users/create')
const setUserPassword = formAction('/api/web/admin/users/password')
const setEnforcedBlocking = formAction('/api/web/admin/enforced-blocking')
const setPoolEnabled = formAction('/api/web/admin/pool-enabled')
const setViewer = formAction('/api/web/admin/viewer')
const deleteUser = formAction('/api/web/admin/users/delete')

export const Route = createFileRoute('/_dash/admin')({
	loader: () => unwrap(api.admin.users.get()),
	component: AdminPage,
})

type Account = ReturnType<typeof Route.useLoaderData>[number]

function AdminPage() {
	const t = useTranslations('dash.admin')
	const accounts = Route.useLoaderData()
	const [picked, setPicked] = useState<string[]>([])
	const [openId, setOpenId] = useState<string | null>(null)
	const openAccount = accounts.find(a => a.id === openId)
	return (
		<>
			<div className='flex flex-wrap items-center justify-between gap-3'>
				<p className='text-sm text-secondary'>{t('lead', { count: accounts.length })}</p>
				<CreateAccountDialog />
			</div>
			{picked.length > 0 && (
				<div className='flex items-center gap-3 text-sm'>
					<span className='text-secondary'>{t('selected', { count: picked.length })}</span>
					{picked.length === 2 && (
						<Link
							to='/admin/$userId'
							params={{ userId: picked[0] }}
							search={{ compare: picked[1] }}
							className={buttonClassName({ size: 'sm' })}
						>
							{t('compare')}
						</Link>
					)}
				</div>
			)}
			<SortableDataTableRoot
				rows={accounts}
				rowKey='id'
				defaultSort={{ direction: 'desc', key: 'createdAt' }}
				columns={[
					{
						key: 'email',
						label: t('account'),
						sortable: true,
						render: (_, a) => (
							<div className='flex items-center gap-2'>
								<Checkbox
									aria-label={t('select', { email: a.email })}
									checked={picked.includes(a.id)}
									disabled={picked.length === 2 && !picked.includes(a.id)}
									onCheckedChange={on =>
										setPicked(on ? [...picked, a.id] : picked.filter(id => id !== a.id))
									}
								/>
								<button
									type='button'
									aria-expanded={openId === a.id}
									onClick={() => setOpenId(openId === a.id ? null : a.id)}
									className='flex cursor-pointer items-center gap-1 text-left'
								>
									<IconChevronRight
										size={16}
										aria-hidden
										className={`shrink-0 text-secondary transition-transform ${openId === a.id ? 'rotate-90' : ''}`}
									/>
									<span>
										<span className='font-medium'>{a.email}</span>
										{a.username && (
											<span className='block text-xs text-secondary'>{a.username}</span>
										)}
									</span>
								</button>
							</div>
						),
					},
					{
						key: 'createdAt',
						label: t('joined'),
						sortable: true,
						render: (_, a) => (
							<span className='text-secondary'>
								<RelativeTime date={a.createdAt} />
							</span>
						),
					},
					{
						key: 'status',
						label: t('status'),
						render: (_, a) => (
							<div className='flex flex-wrap gap-1'>
								{a.deviceLimit !== null && a.activeDevices > a.deviceLimit && (
									<Badge tone='warning' size='sm'>
										{t('overLimit')}
									</Badge>
								)}
								{a.enforcedBlocking && <Badge size='sm'>{t('enforcedBlocking')}</Badge>}
								{a.poolEnabled && <Badge size='sm'>{t('pool')}</Badge>}
								{a.viewer && <Badge size='sm'>{t('viewer')}</Badge>}
								{!a.deletable && <Badge size='sm'>{t('admin')}</Badge>}
							</div>
						),
					},
					{
						key: 'activeDevices',
						label: t('devices'),
						numeric: true,
						sortable: true,
						render: (_, a) => (
							<span
								className={
									a.deviceLimit !== null && a.activeDevices > a.deviceLimit
										? 'text-warning'
										: undefined
								}
							>
								{a.activeDevices}
								{a.deviceLimit !== null && ` / ${a.deviceLimit}`}
							</span>
						),
					},
				]}
			>
				<SortableDataTableTable>
					<SortableDataTableHeader />
					<SortableDataTableBody
						renderItem={(row, index) => (
							<>
								<SortableDataTableRow index={index} />
								{openAccount?.id === row.id && <AccountSettings account={openAccount} />}
							</>
						)}
					/>
				</SortableDataTableTable>
			</SortableDataTableRoot>
		</>
	)
}

/** The expanded row under an account: every admin setting with what it does. */
function AccountSettings({ account: a }: { account: Account }) {
	const t = useTranslations('dash.admin')
	return (
		<tr className='@max-[620px]:block'>
			<td colSpan={4} className='bg-surface-muted/40 px-3 py-4 @max-[620px]:block'>
				<div className='grid gap-6 md:grid-cols-3'>
					<Setting title={t('deviceLimit')} help={t('deviceLimitHelp')}>
						{/* Enter submits: a form with one field needs no button. */}
						<ActionForm
							action={setDeviceLimit}
							loadingMessage={t('updating', { email: a.email })}
							successMessage={t('updated', { email: a.email })}
							errorMessage={t('updateFailed', { email: a.email })}
						>
							<input type='hidden' name='userId' value={a.id} />
							<div className='w-24 [&_label]:sr-only'>
								<Input
									label={t('limitLabel', { email: a.email })}
									defaultValue={a.deviceLimit ?? ''}
									inputMode='numeric'
									min={0}
									name='deviceLimit'
									placeholder={t('noLimit')}
									type='number'
								/>
							</div>
						</ActionForm>
					</Setting>
					<Setting title={t('enforcedBlocking')} help={t('enforcedBlockingHelp')}>
						<SettingToggle
							action={setEnforcedBlocking}
							name='enforcedBlocking'
							userId={a.id}
							email={a.email}
							on={a.enforcedBlocking}
							label={t('enforcedBlockingLabel', { email: a.email })}
						/>
					</Setting>
					<Setting title={t('pool')} help={t('poolHelp')}>
						<SettingToggle
							action={setPoolEnabled}
							name='poolEnabled'
							userId={a.id}
							email={a.email}
							on={a.poolEnabled}
							label={t('poolLabel', { email: a.email })}
						/>
					</Setting>
					{/* An admin account is the one viewers read, never a viewer itself. */}
					{a.deletable && (
						<Setting title={t('viewer')} help={t('viewerHelp')}>
							<SettingToggle
								action={setViewer}
								name='viewer'
								userId={a.id}
								email={a.email}
								on={a.viewer}
								label={t('viewerLabel', { email: a.email })}
							/>
						</Setting>
					)}
				</div>
				<div className='mt-4 flex flex-wrap gap-2'>
					<Link
						to='/admin/$userId'
						params={{ userId: a.id }}
						className={buttonClassName({ size: 'sm', variant: 'secondary' })}
					>
						{t('view')}
					</Link>
					<SetPasswordDialog userId={a.id} email={a.email} />
					{a.deletable && <DeleteDialog userId={a.id} email={a.email} />}
				</div>
			</td>
		</tr>
	)
}

function Setting({ title, help, children }: { title: string; help: string; children: ReactNode }) {
	return (
		<div className='flex flex-col gap-2'>
			<div className='flex items-center justify-between gap-3'>
				<span className='text-sm font-medium'>{title}</span>
				{children}
			</div>
			<p className='text-xs text-secondary'>{help}</p>
		</div>
	)
}

/** Closes on success; the popup unmounts, so the password does not stay in the field. */
function CreateAccountDialog() {
	const t = useTranslations('dash.admin')
	const tActions = useTranslations('dash.actions')
	const [open, setOpen] = useState(false)
	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger render={<Button size='sm' />}>
				<IconPlus size={16} aria-hidden />
				{t('create')}
			</DialogTrigger>
			<DialogPopup>
				<DialogHeader title={t('create')} />
				<DialogBody>
					<ActionForm
						action={createUser}
						onSuccess={() => setOpen(false)}
						className='grid gap-4'
						loadingMessage={t('creating')}
						successMessage={t('created')}
						errorMessage={t('createFailed')}
					>
						<Input label={t('createEmail')} name='email' type='email' required autoComplete='off' />
						<Input
							label={t('newPassword')}
							name='password'
							type='password'
							required
							minLength={8}
							autoComplete='new-password'
						/>
						<div className='flex justify-end gap-2'>
							<DialogClose render={<Button variant='secondary' type='button' />}>
								{tActions('cancel')}
							</DialogClose>
							<Button type='submit'>{t('create')}</Button>
						</div>
					</ActionForm>
				</DialogBody>
			</DialogPopup>
		</Dialog>
	)
}

function DeleteDialog({ userId, email }: { userId: string; email: string }) {
	const t = useTranslations('dash.admin')
	const tActions = useTranslations('dash.actions')
	return (
		<Dialog>
			<DialogTrigger render={<Button variant='danger' size='sm' />}>{t('delete')}</DialogTrigger>
			<DialogPopup>
				<DialogHeader title={t('deleteTitle', { email })} description={t('deleteDescription')} />
				<DialogBody>
					<ActionForm
						action={deleteUser}
						loadingMessage={t('deleting', { email })}
						successMessage={t('deleted', { email })}
						errorMessage={t('deleteFailed', { email })}
					>
						<input type='hidden' name='userId' value={userId} />
						<div className='flex justify-end gap-2'>
							<DialogClose render={<Button variant='secondary' type='button' />}>
								{tActions('cancel')}
							</DialogClose>
							<DialogClose render={<Button type='submit' variant='danger' />}>{t('delete')}</DialogClose>
						</div>
					</ActionForm>
				</DialogBody>
			</DialogPopup>
		</Dialog>
	)
}
/** Closes on success so the new password does not stay on screen. */
function SetPasswordDialog({ userId, email }: { userId: string; email: string }) {
	const t = useTranslations('dash.admin')
	const tActions = useTranslations('dash.actions')
	const [open, setOpen] = useState(false)
	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger render={<Button variant='secondary' size='sm' />}>{t('setPassword')}</DialogTrigger>
			<DialogPopup>
				<DialogHeader title={t('setPasswordTitle', { email })} description={t('setPasswordDescription')} />
				<DialogBody>
					<ActionForm
						action={setUserPassword}
						onSuccess={() => setOpen(false)}
						className='grid gap-4'
						loadingMessage={t('updating', { email })}
						successMessage={t('updated', { email })}
						errorMessage={t('updateFailed', { email })}
					>
						<input type='hidden' name='userId' value={userId} />
						<Input
							label={t('newPassword')}
							name='password'
							type='password'
							required
							minLength={8}
							autoComplete='new-password'
						/>
						<div className='flex justify-end gap-2'>
							<DialogClose render={<Button variant='secondary' type='button' />}>
								{tActions('cancel')}
							</DialogClose>
							<Button type='submit'>{tActions('save')}</Button>
						</div>
					</ActionForm>
				</DialogBody>
			</DialogPopup>
		</Dialog>
	)
}

/** One admin-only switch of an account. Saves on change, like the devices page's blocking toggle. */
function SettingToggle({
	action,
	name,
	userId,
	email,
	on,
	label,
}: {
	action: FormAction
	name: string
	userId: string
	email: string
	on: boolean
	label: string
}) {
	const t = useTranslations('dash.admin')
	const form = useRef<HTMLFormElement>(null)
	const [checked, setChecked] = useState(on)

	// Submit after the state lands in the hidden input.
	useEffect(() => {
		if (checked !== on) {
			form.current?.requestSubmit()
		}
	}, [checked, on])

	return (
		<ActionForm
			ref={form}
			action={action}
			loadingMessage={t('updating', { email })}
			successMessage={t('updated', { email })}
			errorMessage={t('updateFailed', { email })}
		>
			<input type='hidden' name='userId' value={userId} />
			{checked && <input type='hidden' name={name} value='on' />}
			<Switch checked={checked} onCheckedChange={setChecked} aria-label={label} />
		</ActionForm>
	)
}
