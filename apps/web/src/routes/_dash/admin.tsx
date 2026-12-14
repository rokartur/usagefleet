import { useEffect, useRef, useState } from 'react'
import { Button } from '@rokartur/ui/button'
import { Checkbox } from '@rokartur/ui/checkbox'
import { Dialog, DialogBody, DialogClose, DialogHeader, DialogPopup, DialogTrigger } from '@rokartur/ui/dialog'
import { Input } from '@rokartur/ui/input'
import {
	SortableDataTableBody,
	SortableDataTableHeader,
	SortableDataTableRoot,
	SortableDataTableTable,
} from '@rokartur/ui/sortable-data-table'
import { Switch } from '@rokartur/ui/switch'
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
const deleteUser = formAction('/api/web/admin/users/delete')

export const Route = createFileRoute('/_dash/admin')({
	loader: () => unwrap(api.admin.users.get()),
	component: AdminPage,
})

function AdminPage() {
	const t = useTranslations('dash.admin')
	const tActions = useTranslations('dash.actions')
	const accounts = Route.useLoaderData()
	const [picked, setPicked] = useState<string[]>([])
	const [created, setCreated] = useState(0)
	return (
		<>
			<p className='text-sm text-secondary'>{t('lead', { count: accounts.length })}</p>
			<ActionForm
				// Remounted after each account so the password does not stay in the field.
				key={created}
				action={createUser}
				onSuccess={() => setCreated(count => count + 1)}
				className='flex flex-wrap items-end gap-2'
				loadingMessage={t('creating')}
				successMessage={t('created')}
				errorMessage={t('createFailed')}
			>
				<div className='w-64'>
					<Input label={t('createEmail')} name='email' type='email' required autoComplete='off' />
				</div>
				<div className='w-56'>
					<Input
						label={t('newPassword')}
						name='password'
						type='password'
						required
						minLength={8}
						autoComplete='new-password'
					/>
				</div>
				<Button type='submit'>{t('create')}</Button>
			</ActionForm>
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
							<>
								<Checkbox
									aria-label={t('select', { email: a.email })}
									checked={picked.includes(a.id)}
									disabled={picked.length === 2 && !picked.includes(a.id)}
									onCheckedChange={on =>
										setPicked(on ? [...picked, a.id] : picked.filter(id => id !== a.id))
									}
									className='mr-2 align-middle'
								/>
								<span className='font-medium'>{a.email}</span>
								{a.username && <p className='text-xs text-secondary'>{a.username}</p>}
							</>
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
					{
						key: 'deviceLimit',
						label: t('deviceLimit'),
						render: (_, a) => (
							<ActionForm
								action={setDeviceLimit}
								className='flex items-center gap-2'
								loadingMessage={t('updating', { email: a.email })}
								successMessage={t('updated', { email: a.email })}
								errorMessage={t('updateFailed', { email: a.email })}
							>
								<input type='hidden' name='userId' value={a.id} />
								{/* The column header already names the field; the label stays for screen readers. */}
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
								<Button type='submit' variant='secondary' size='sm'>
									{tActions('save')}
								</Button>
							</ActionForm>
						),
					},
					{
						key: 'enforcedBlocking',
						label: t('enforcedBlocking'),
						render: (_, a) => (
							<SettingToggle
								action={setEnforcedBlocking}
								name='enforcedBlocking'
								userId={a.id}
								email={a.email}
								on={a.enforcedBlocking}
								label={t('enforcedBlockingLabel', { email: a.email })}
							/>
						),
					},
					{
						key: 'poolEnabled',
						label: t('pool'),
						render: (_, a) => (
							<SettingToggle
								action={setPoolEnabled}
								name='poolEnabled'
								userId={a.id}
								email={a.email}
								on={a.poolEnabled}
								label={t('poolLabel', { email: a.email })}
							/>
						),
					},
					{
						key: 'actions',
						label: '',
						render: (_, a) => (
							<div className='flex gap-2'>
								<Link
									to='/admin/$userId'
									params={{ userId: a.id }}
									className={buttonClassName({ size: 'sm', variant: 'secondary' })}
								>
									{t('view')}
								</Link>
								<SetPasswordDialog userId={a.id} email={a.email} />
								{a.deletable && (
									<Dialog>
										<DialogTrigger render={<Button variant='danger' size='sm' />}>
											{t('delete')}
										</DialogTrigger>
										<DialogPopup>
											<DialogHeader
												title={t('deleteTitle', { email: a.email })}
												description={t('deleteDescription')}
											/>
											<DialogBody>
												<ActionForm
													action={deleteUser}
													loadingMessage={t('deleting', { email: a.email })}
													successMessage={t('deleted', { email: a.email })}
													errorMessage={t('deleteFailed', { email: a.email })}
												>
													<input type='hidden' name='userId' value={a.id} />
													<div className='flex justify-end gap-2'>
														<DialogClose
															render={<Button variant='secondary' type='button' />}
														>
															{tActions('cancel')}
														</DialogClose>
														<DialogClose render={<Button type='submit' variant='danger' />}>
															{t('delete')}
														</DialogClose>
													</div>
												</ActionForm>
											</DialogBody>
										</DialogPopup>
									</Dialog>
								)}
							</div>
						),
					},
				]}
			>
				<SortableDataTableTable>
					<SortableDataTableHeader />
					<SortableDataTableBody />
				</SortableDataTableTable>
			</SortableDataTableRoot>
		</>
	)
}

/** One admin-only switch of an account. Saves on change, like the devices page's blocking toggle. */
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
