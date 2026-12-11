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
import { createServerFn } from '@tanstack/react-start'
import { useTranslations } from 'use-intl'
import { PoolAccounts } from '@/components/PoolAccounts'
import type { PoolView } from '@/components/PoolAccounts'
import { ResetPushToggle } from '@/components/ResetPushToggle'
import { ThemeToggle } from '@/components/theme-toggle'
import { authClient } from '@/lib/auth-client'
import { ensureSettings } from '@/lib/data'
import { isAdminEmail } from '@/lib/flags'
import { poolAccounts } from '@/lib/pool'
import { pushPublicKey, RESET_PUSH_MIN_PCT } from '@/lib/reset-push'
import { requireUser } from '@/lib/session'
import { siteUrl } from '@/lib/site'
import { poolUsed } from '@/lib/usage/pool'

/** Null hides the section: the pool is off and holds no account the user could still disconnect. */
async function poolView(userId: string): Promise<PoolView | null> {
	const [settings, accounts] = await Promise.all([ensureSettings(userId), poolAccounts(userId)])
	if (!settings.poolEnabled && accounts.length === 0) {
		return null
	}
	const now = new Date()
	return {
		accounts: accounts.map(a => ({
			id: a.id,
			name: a.email ?? a.orgName ?? a.id,
			resetsAt: a.fiveHourResetsAt && a.fiveHourResetsAt > now ? a.fiveHourResetsAt.toISOString() : null,
			...poolUsed([a], now),
		})),
		canAdd: settings.poolEnabled,
		used: poolUsed(accounts, now),
	}
}

const accountData = createServerFn().handler(async () => {
	const user = await requireUser()
	return {
		email: user.email,
		isAdmin: isAdminEmail(user.email),
		pushKey: pushPublicKey(),
		pushMinPct: RESET_PUSH_MIN_PCT,
		pool: await poolView(user.id),
		siteUrl: siteUrl(),
	}
})

export const Route = createFileRoute('/_dash/account')({
	loader: () => accountData(),
	component: AccountPage,
})

/** Account settings on one page, one ruled row per topic. */
function AccountPage() {
	const t = useTranslations('dash.settings')
	const { email, isAdmin, pushKey, pushMinPct, pool, siteUrl } = Route.useLoaderData()
	const tPool = useTranslations('dash.pool')
	const tPush = useTranslations('dash.resetPush')

	return (
		<div className='flex flex-col gap-10'>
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
		<section className='grid gap-4 rounded-(--radius-surface) border bg-surface p-6 md:grid-cols-[16rem_minmax(0,1fr)] md:gap-10'>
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
