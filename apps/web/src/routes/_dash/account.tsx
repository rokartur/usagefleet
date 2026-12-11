import { useState } from 'react'
import { AlertContent, AlertIcon, AlertRoot, AlertTitle } from '@rokartur/ui/alert'
import { Button } from '@rokartur/ui/button'
import { Dialog, DialogBody, DialogClose, DialogHeader, DialogPopup, DialogTrigger } from '@rokartur/ui/dialog'
import { useToastStack } from '@rokartur/ui/toast-stack'
import { IconKey } from '@tabler/icons-react'
import { createFileRoute, useRouter } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { eq } from 'drizzle-orm'
import { useTranslations } from 'use-intl'
import { DevPlanPanel, PlanSection } from '@/components/billing/PlanSection'
import { PROVIDERS, ProviderMark } from '@/components/OAuthSignIn'
import type { ProviderId } from '@/components/OAuthSignIn'
import { PoolAccounts } from '@/components/PoolAccounts'
import type { PoolView } from '@/components/PoolAccounts'
import { ResetPushToggle } from '@/components/ResetPushToggle'
import { ThemeToggle } from '@/components/theme-toggle'
import { db } from '@/db'
import { account } from '@/db/schema'
import { authClient } from '@/lib/auth-client'
import { accountPlan } from '@/lib/billing'
import { ensureSettings, listDevices } from '@/lib/data'
import { isAdminEmail } from '@/lib/flags'
import { detectLocale, LOCALE_CURRENCY } from '@/lib/i18n'
import { isPaidPlan } from '@/lib/plans'
import type { PaidPlan } from '@/lib/plans'
import { poolAccounts } from '@/lib/pool'
import { pushPublicKey, RESET_PUSH_MIN_PCT } from '@/lib/reset-push'
import { requireUser } from '@/lib/session'
import { siteUrl } from '@/lib/site'
import { planPrices } from '@/lib/stripe-prices'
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
	const [linked, plan, devices, prices, pool] = await Promise.all([
		db.select({ id: account.id, providerId: account.providerId }).from(account).where(eq(account.userId, user.id)),
		accountPlan(user.id),
		listDevices(user.id),
		planPrices(LOCALE_CURRENCY[detectLocale()]),
		poolView(user.id),
	])
	return {
		email: user.email,
		connected: linked,
		plan,
		prices,
		activeDevices: devices.filter(d => !d.revoked).length,
		isAdmin: isAdminEmail(user.email),
		pushKey: pushPublicKey(),
		pushMinPct: RESET_PUSH_MIN_PCT,
		pool,
		siteUrl: siteUrl(),
	}
})

/** Both params are URL input. `plan` arrives from a landing-page pricing CTA that
 *  survived sign-in, so it only highlights a row after being narrowed to a real
 *  plan. `error` comes back from an OAuth redirect and is only ever compared,
 *  never rendered: better-auth owns the code list (email_doesn't_match,
 *  account_already_linked, ...). A repeated ?error= decodes to an array, so take
 *  the first entry rather than falling through to no message at all. */
function validateSearch(search: Record<string, unknown>): { plan?: PaidPlan; error?: string } {
	const error = Array.isArray(search.error) ? search.error[0] : search.error
	return {
		plan: typeof search.plan === 'string' && isPaidPlan(search.plan) ? search.plan : undefined,
		error: typeof error === 'string' ? error : undefined,
	}
}

export const Route = createFileRoute('/_dash/account')({
	validateSearch,
	loader: () => accountData(),
	component: AccountPage,
})

/** Billing and settings on one page, one ruled row per topic. */
function AccountPage() {
	const t = useTranslations('dash.settings')
	const tBilling = useTranslations('billing')
	const { email, connected, plan, prices, activeDevices, isAdmin, pushKey, pushMinPct, pool, siteUrl } =
		Route.useLoaderData()
	const tPool = useTranslations('dash.pool')
	const tPush = useTranslations('dash.resetPush')
	const { plan: preselected, error } = Route.useSearch()

	return (
		<div className='flex flex-col gap-10'>
			<Section id='plan' title={tBilling('current.label')}>
				<PlanSection plan={plan} prices={prices} activeDevices={activeDevices} preselected={preselected} />
			</Section>

			{import.meta.env.DEV && (
				<Section title={tBilling('dev.title')} description={tBilling('dev.lead')}>
					<DevPlanPanel plan={plan} />
				</Section>
			)}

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
				title={t('signInMethods')}
				description={t.rich('signInMethodsDescription', {
					email,
					mark: chunks => <span className='text-foreground'>{chunks}</span>,
				})}
			>
				<SignInMethods email={email} connected={connected} linkError={error} />
			</Section>

			<Section title={t('delete.title')} description={t('delete.description')}>
				<DeleteAccount subscribed={plan.plan !== 'free'} planName={plan.plan} isAdmin={isAdmin} />
			</Section>
		</div>
	)
}

/** Title on the left, the control on the right; stacks below md. */
function Section({
	id,
	title,
	description,
	children,
}: {
	id?: string
	title: string
	description?: React.ReactNode
	children: React.ReactNode
}) {
	return (
		<section
			id={id}
			className='grid gap-4 rounded-(--radius-surface) border bg-surface p-6 md:grid-cols-[16rem_minmax(0,1fr)] md:gap-10'
		>
			<div>
				<h2 className='text-sm font-medium'>{title}</h2>
				{description && <p className='mt-1 text-sm text-secondary'>{description}</p>}
			</div>
			<div className='min-w-0'>{children}</div>
		</section>
	)
}

const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[]

/** Codes better-auth appends to errorCallbackURL when a link attempt fails,
 *  mapped to a message key. Anything unrecognised falls back rather than
 *  leaking a raw code. */
function linkErrorKey(code: string) {
	switch (code.toLowerCase()) {
		case "email_doesn't_match": {
			return 'linkErrorMismatch' as const
		}
		case 'account_already_linked': {
			return 'linkErrorAlreadyLinked' as const
		}
		default: {
			return 'linkErrorGeneric' as const
		}
	}
}

/** Connect/disconnect the ways this account can sign in: the OAuth providers
 *  plus the password.
 *
 *  Linking is deliberately not given a "which email?" choice: better-auth only
 *  attaches a provider whose verified address matches this account's, so the
 *  button either works or reports a mismatch. */
function SignInMethods({
	email,
	connected,
	linkError,
}: {
	email: string
	connected: { id: string; providerId: string }[]
	linkError?: string
}) {
	const t = useTranslations('dash.settings')
	const tActions = useTranslations('dash.actions')
	const { toast } = useToastStack()
	const router = useRouter()
	const [busy, setBusy] = useState<ProviderId | 'password' | null>(null)
	const linkedCount = connected.filter(row => PROVIDER_IDS.some(id => id === row.providerId)).length
	// better-auth stores a password under the 'credential' provider, so its
	// presence means unlinking the last provider still leaves a way in.
	const hasPassword = connected.some(row => row.providerId === 'credential')

	async function run(provider: ProviderId, op: () => Promise<{ error?: { message?: string } | null }>) {
		setBusy(provider)
		const { error } = await op()
		// A successful link navigates to the provider instead of returning, so only
		// the failure path and unlink ever get here.
		setBusy(null)
		if (error) {
			toast({
				title: t('updateFailed'),
				description: error.message ?? tActions('retry'),
				type: 'error',
			})
			return
		}
		router.invalidate()
	}

	/** Setting a first password and changing an existing one are the same flow:
	 *  a mailed link, so the address still has to be reachable. reset-password
	 *  creates the credential account when there is none yet. */
	async function mailPasswordLink() {
		setBusy('password')
		const { error } = await authClient.requestPasswordReset({ email, redirectTo: '/reset-password' })
		setBusy(null)
		toast(
			error
				? {
						title: t('mailFailed'),
						description: error.message ?? tActions('retry'),
						type: 'error',
					}
				: {
						title: t('mailSent'),
						description: t('mailSentHint', { email }),
						type: 'success',
					},
		)
	}

	return (
		<div>
			{linkError && (
				<AlertRoot tone='danger' className='mb-3'>
					<AlertIcon />
					<AlertContent>
						<AlertTitle>{t(linkErrorKey(linkError), { email })}</AlertTitle>
					</AlertContent>
				</AlertRoot>
			)}
			<div className='flex flex-col divide-y border-y'>
				{PROVIDER_IDS.map(id => {
					const linked = connected.find(row => row.providerId === id)
					const isConnected = linked !== undefined
					const isLast = isConnected && linkedCount === 1 && !hasPassword
					return (
						<div key={id} className='flex items-center justify-between gap-4 py-3'>
							<div className='flex items-center gap-2'>
								<ProviderMark provider={id} />
								<span>{PROVIDERS[id].name}</span>
							</div>
							<div className='flex items-center gap-3'>
								<span className='text-sm text-secondary'>
									{isConnected ? t('connected') : t('notConnected')}
								</span>
								<Button
									variant='secondary'
									size='sm'
									loading={busy === id}
									disabled={(busy !== null && busy !== id) || isLast}
									// Removing the only way in would lock the account out for good.
									title={isLast ? t('unlinkLastHint') : undefined}
									onClick={() =>
										run(id, () =>
											linked
												? // better-auth 1.7 unlinks by account row, not by provider.
													authClient.unlinkAccount({ accountId: linked.id })
												: authClient.linkSocial({
														provider: id,
														callbackURL: '/account',
														// Without this the provider bounces failures to
														// better-auth's bare /api/auth/error page.
														errorCallbackURL: '/account',
													}),
										)
									}
								>
									{isConnected ? t('disconnect') : t('connect')}
								</Button>
							</div>
						</div>
					)
				})}
				<div className='flex items-center justify-between gap-4 py-3'>
					<div className='flex items-center gap-2'>
						<IconKey aria-hidden='true' className='size-4' />
						<span>{t('password')}</span>
					</div>
					<div className='flex items-center gap-3'>
						<span className='text-sm text-secondary'>{hasPassword ? t('set') : t('notSet')}</span>
						{/* No "remove password": it is the fallback that keeps unlinking
						    the last provider from locking the account out. */}
						<Button
							variant='secondary'
							size='sm'
							loading={busy === 'password'}
							disabled={busy !== null && busy !== 'password'}
							onClick={mailPasswordLink}
						>
							{hasPassword ? t('passwordChange') : t('passwordSet')}
						</Button>
					</div>
				</div>
			</div>
		</div>
	)
}

/** Irreversible account deletion, refused while a subscription is live or the
 *  address is an admin one.
 *
 *  Both rules are enforced in auth.ts's beforeDelete hook — this only saves the
 *  user a round-trip. */
function DeleteAccount({ subscribed, planName, isAdmin }: { subscribed: boolean; planName: string; isAdmin: boolean }) {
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
			) : subscribed ? (
				<p className='text-sm text-secondary'>
					{t.rich('subscribed', {
						cancel: chunks => (
							<a href='#plan' className='text-foreground underline underline-offset-4'>
								{chunks}
							</a>
						),
						mark: chunks => <span className='text-foreground'>{chunks}</span>,
						plan: planName,
					})}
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
