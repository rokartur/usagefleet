import type { FormEvent } from 'react'
import { useState } from 'react'
import { Button } from '@rokartur/ui/button'
import { Dialog, DialogBody, DialogClose, DialogHeader, DialogPopup, DialogTrigger } from '@rokartur/ui/dialog'
import {
	PasswordFieldControl,
	PasswordFieldInput,
	PasswordFieldLabel,
	PasswordFieldRoot,
	PasswordFieldToggle,
} from '@rokartur/ui/password-field'
import { useToastStack } from '@rokartur/ui/toast-stack'
import { createFileRoute } from '@tanstack/react-router'
import { cn } from 'cn'
import { useTranslations } from 'use-intl'
import { PoolAccounts } from '@/components/PoolAccounts'
import { ResetPushToggle } from '@/components/ResetPushToggle'
import { ThemeToggle } from '@/components/theme-toggle'
import { PANEL } from '@/components/usage-ui'
import { api, unwrap } from '@/lib/api'
import { authClient } from '@/lib/auth-client'

export const Route = createFileRoute('/_dash/account')({
	loader: () => unwrap(api.account.get()),
	component: AccountPage,
})

/** Account settings on one page, one ruled row per topic. */
function AccountPage() {
	const t = useTranslations('dash.settings')
	const { email, isAdmin, pushKey, pushMinPct, pool, siteUrl } = Route.useLoaderData()
	const { viewer } = Route.useRouteContext()
	const tPool = useTranslations('dash.pool')
	const tPush = useTranslations('dash.resetPush')

	return (
		<div className={cn(PANEL, 'divide-y')}>
			<Section title={t('appearance')} description={t('appearanceDescription')}>
				<ThemeToggle />
			</Section>

			{pushKey && (
				<Section title={tPush('title')} description={tPush('description', { pct: pushMinPct })}>
					<ResetPushToggle publicKey={pushKey} />
				</Section>
			)}

			{pool && (
				<Section
					title={tPool('title')}
					description={
						<>
							{tPool('description')}
							<span className='mt-3 block'>
								{tPool.rich('agentHint', {
									url: siteUrl,
									mark: chunks => <span className='text-foreground'>{chunks}</span>,
								})}
							</span>
						</>
					}
				>
					<PoolAccounts pool={pool} />
				</Section>
			)}

			{!viewer && (
				<>
					<Section
						title={t('password')}
						description={t.rich('passwordDescription', {
							email,
							mark: chunks => <span className='text-foreground'>{chunks}</span>,
						})}
					>
						<ChangePassword />
					</Section>

					<Section title={t('delete.title')} description={t('delete.description')}>
						<DeleteAccount isAdmin={isAdmin} />
					</Section>
				</>
			)}
		</div>
	)
}

/** Title on the left, the control on the right; stacks below md. */
function Section({
	title,
	description,
	children,
}: {
	title: string
	description?: React.ReactNode
	children: React.ReactNode
}) {
	return (
		<section className='grid gap-4 p-5 md:grid-cols-[16rem_minmax(0,1fr)] md:gap-10'>
			<div>
				<h2 className='text-sm font-medium'>{title}</h2>
				{description && <p className='mt-1 text-sm text-secondary'>{description}</p>}
			</div>
			<div className='min-w-0'>{children}</div>
		</section>
	)
}

/** Takes the current password, so a borrowed session cannot change it, and signs out every other session. */
function ChangePassword() {
	const t = useTranslations('dash.settings')
	const tForm = useTranslations('auth.form')
	const tActions = useTranslations('dash.actions')
	const { toast } = useToastStack()
	const [pending, setPending] = useState(false)
	const toggle = { hidePassword: tForm('hidePassword'), showPassword: tForm('showPassword') }

	async function onSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault()
		const form = event.currentTarget
		const fields = new FormData(form)
		setPending(true)
		const { error } = await authClient.changePassword({
			currentPassword: String(fields.get('currentPassword')),
			newPassword: String(fields.get('newPassword')),
			revokeOtherSessions: true,
		})
		setPending(false)
		if (error) {
			toast({ title: t('passwordFailed'), description: error.message ?? tActions('retry'), type: 'error' })
			return
		}
		form.reset()
		toast({ title: t('passwordChanged'), type: 'success' })
	}

	return (
		<form method='post' onSubmit={onSubmit} className='grid max-w-sm gap-4'>
			<PasswordFieldRoot>
				<PasswordFieldLabel>{t('passwordCurrent')}</PasswordFieldLabel>
				<PasswordFieldControl>
					<PasswordFieldInput name='currentPassword' required autoComplete='current-password' />
					<PasswordFieldToggle messages={toggle} />
				</PasswordFieldControl>
			</PasswordFieldRoot>
			<PasswordFieldRoot>
				<PasswordFieldLabel>{t('passwordNew')}</PasswordFieldLabel>
				<PasswordFieldControl>
					<PasswordFieldInput
						name='newPassword'
						required
						minLength={8}
						autoComplete='new-password'
						placeholder={tForm('passwordPlaceholder')}
					/>
					<PasswordFieldToggle messages={toggle} />
				</PasswordFieldControl>
			</PasswordFieldRoot>
			<Button type='submit' variant='secondary' loading={pending} className='justify-self-start'>
				{t('passwordChange')}
			</Button>
		</form>
	)
}

/** Irreversible account deletion, refused while the address is an admin one.
 *
 *  The rule is enforced in auth.ts's beforeDelete hook — this only saves the
 *  user a round-trip. */
function DeleteAccount({ isAdmin }: { isAdmin: boolean }) {
	const t = useTranslations('dash.settings.delete')
	const tActions = useTranslations('dash.actions')
	const { toast } = useToastStack()
	const [pending, setPending] = useState(false)

	return (
		<div>
			{isAdmin ? (
				<p className='text-sm text-secondary'>
					{t.rich('adminBlocked', { env: chunks => <span className='text-foreground'>{chunks}</span> })}
				</p>
			) : (
				<Dialog>
					<DialogTrigger render={<Button variant='danger' disabled={pending} />}>{t('title')}</DialogTrigger>
					<DialogPopup>
						<DialogHeader title={t('confirmTitle')} description={t('confirmDescription')} />
						<DialogBody className='flex justify-end gap-2'>
							<DialogClose render={<Button variant='secondary' disabled={pending} />}>
								{tActions('cancel')}
							</DialogClose>
							<Button
								variant='danger'
								loading={pending}
								onClick={async () => {
									// The dialog stays open: on failure the message belongs here,
									// and on success the browser leaves the page anyway.
									setPending(true)
									const { error } = await authClient.deleteUser()
									if (error) {
										setPending(false)
										toast({
											title: t('failed'),
											// better-auth rejects a stale session on sensitive
											// routes, and its message says so.
											description: error.message ?? tActions('retry'),
											type: 'error',
										})
										return
									}
									// Full reload rather than a router navigation: the session
									// cookie is gone, so every cached loader result is stale.
									window.location.href = '/'
								}}
							>
								{t('title')}
							</Button>
						</DialogBody>
					</DialogPopup>
				</Dialog>
			)}
		</div>
	)
}
