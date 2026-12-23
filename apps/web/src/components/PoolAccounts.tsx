import { useEffect, useState } from 'react'
import { Button } from '@rokartur/ui/button'
import { Dialog, DialogBody, DialogHeader, DialogPopup } from '@rokartur/ui/dialog'
import { Input } from '@rokartur/ui/input'
import { useToastStack } from '@rokartur/ui/toast-stack'
import { IconArrowDown, IconArrowUp } from '@tabler/icons-react'
import { useRouter } from '@tanstack/react-router'
import { formatPct } from '@usagefleet/shared/format'
import { useLocale, useTranslations } from 'use-intl'
import { ActionForm } from '@/components/ActionForm'
import { clockLabel } from '@/components/ResetCountdown'
import { useMounted } from '@/hooks/use-mounted'
import {
	connectPoolAccount,
	disconnectPoolAccount,
	pollGrokPoolLogin,
	prioritizePoolAccount,
	startGrokPoolLogin,
	startPoolLogin,
} from '@/lib/actions'

interface Windows {
	/** False once Anthropic took the 5h window off the account: fiveHourPct then reads 0 and means nothing. */
	hasFiveHour: boolean
	fiveHourPct: number
	sevenDayPct: number
}

type Provider = 'claude' | 'codex' | 'grok'

export interface PoolView {
	accounts: (Windows & {
		id: string
		name: string
		provider: Provider
		resetsAt: string | null
		weekResetsAt: string | null
	})[]
	used: (Windows & { count: number; provider: Provider; manual: boolean })[]
	canAdd: readonly Provider[]
}

/** The accounts the pool serves from, each with its provider's own percentages, and their sum per provider. */
export function PoolAccounts({ pool }: { pool: PoolView }) {
	const t = useTranslations('dash.pool')
	const locale = useLocale()
	// The reset clock is in the viewer's timezone, which the server does not share.
	const mounted = useMounted()

	return (
		<div>
			<div className='flex flex-col divide-y divide-border border-y border-border'>
				{pool.accounts.length === 0 && <p className='py-3 text-sm text-secondary'>{t('empty')}</p>}
				{pool.used.map(({ provider, count, manual }) => {
					const accounts = pool.accounts.filter(a => a.provider === provider)
					const reorder = count > 1 && pool.canAdd.includes(provider)
					return (
						<div key={provider} className='divide-y'>
							{reorder && (
								<div className='flex items-center justify-between gap-2 py-2'>
									<span className='text-sm font-medium'>
										{t(`provider.${provider}`)} · {t(manual ? 'manual' : 'auto')}
									</span>
									<PriorityButton account={accounts[0]} move={manual ? 'auto' : 'manual'} />
								</div>
							)}
							{accounts.map((account, index) => {
								const clock = mounted ? clockLabel(account.resetsAt, locale) : null
								return (
									<div key={account.id} className='flex items-center gap-2 py-3'>
										{reorder && (
											<div className='flex shrink-0 gap-1'>
												<PriorityButton account={account} move='up' disabled={index === 0} />
												<PriorityButton
													account={account}
													move='down'
													disabled={index === count - 1}
												/>
											</div>
										)}
										<div className='min-w-0 flex-1'>
											<div className='truncate'>{account.name}</div>
											<div className='text-xs text-secondary tabular-nums'>
												{t(`provider.${account.provider}`)}
												{/* xAI reports no windows, so a Grok account has no percentages to show. */}
												{account.provider !== 'grok' &&
													` · ${t(account.hasFiveHour ? 'windows' : 'windowsWeek', {
														fiveHour: formatPct(account.fiveHourPct),
														sevenDay: formatPct(account.sevenDayPct),
													})}`}
												{clock && ` · ${t('reset', { clock })}`}
											</div>
										</div>
										<ActionForm
											action={disconnectPoolAccount}
											loadingMessage={t('disconnecting')}
											successMessage={t('disconnected')}
										>
											<input type='hidden' name='accountId' value={account.id} />
											<Button type='submit' variant='secondary' size='sm'>
												{t('disconnect')}
											</Button>
										</ActionForm>
									</div>
								)
							})}
						</div>
					)
				})}
			</div>
			<div className='mt-4 flex flex-wrap items-center justify-between gap-3'>
				<div className='grid gap-1 text-xs text-secondary tabular-nums'>
					{pool.used
						.filter(used => used.provider !== 'grok')
						.map(used => (
							<span key={used.provider}>
								{t(used.hasFiveHour ? 'total' : 'totalWeek', {
									capacity: formatPct(used.count * 100),
									fiveHour: formatPct(used.fiveHourPct),
									provider: t(`provider.${used.provider}`),
									sevenDay: formatPct(used.sevenDayPct),
								})}
							</span>
						))}
				</div>
				<div className='flex flex-wrap gap-2'>
					{pool.canAdd.map(provider =>
						provider === 'grok' ? (
							<AddGrokAccount key={provider} />
						) : (
							<AddPoolAccount key={provider} provider={provider} />
						),
					)}
				</div>
			</div>
		</div>
	)
}

function PriorityButton({
	account,
	move,
	disabled,
}: {
	account: PoolView['accounts'][number]
	move: 'up' | 'down' | 'manual' | 'auto'
	disabled?: boolean
}) {
	const t = useTranslations('dash.pool')
	const arrow = move === 'up' || move === 'down'
	const label = arrow ? t(move, { name: account.name }) : t(move === 'manual' ? 'useOrder' : 'useAuto')
	return (
		<ActionForm action={prioritizePoolAccount} loadingMessage={t('savingOrder')} successMessage={t('savedOrder')}>
			<input type='hidden' name='accountId' value={account.id} />
			<input type='hidden' name='provider' value={account.provider} />
			<input type='hidden' name='move' value={move} />
			<Button
				type='submit'
				variant='secondary'
				size='sm'
				className={arrow ? 'size-8 p-0' : undefined}
				disabled={disabled}
				aria-label={label}
				title={label}
			>
				{move === 'up' ? <IconArrowUp size={16} /> : move === 'down' ? <IconArrowDown size={16} /> : label}
			</Button>
		</ActionForm>
	)
}

/** xAI's device login: the user confirms a short code on xAI's page while this polls until it goes through. */
function AddGrokAccount() {
	const t = useTranslations('dash.pool.grok')
	const tPool = useTranslations('dash.pool')
	const { toast } = useToastStack()
	const router = useRouter()
	const [login, setLogin] = useState<Awaited<ReturnType<typeof startGrokPoolLogin>> | null>(null)
	const [starting, setStarting] = useState(false)

	useEffect(() => {
		if (!login) {
			return
		}
		let cancelled = false
		let delayMs = login.intervalSec * 1000
		let timer: ReturnType<typeof setTimeout>
		async function poll(deviceCode: string) {
			const state = await pollGrokPoolLogin({ data: { deviceCode } }).catch(() => null)
			if (cancelled) {
				return
			}
			if (state === null || state === 'connected') {
				setLogin(null)
				toast(
					state
						? { title: tPool('connected'), type: 'success' }
						: { title: t('connectFailed'), type: 'error' },
				)
				await router.invalidate()
				return
			}
			// RFC 8628: slow_down asks for five more seconds between polls, for good.
			delayMs += state === 'slow_down' ? 5000 : 0
			timer = setTimeout(poll, delayMs, deviceCode)
		}
		timer = setTimeout(poll, delayMs, login.deviceCode)
		return () => {
			cancelled = true
			clearTimeout(timer)
		}
	}, [login, router, t, tPool, toast])

	async function start() {
		setStarting(true)
		try {
			setLogin(await startGrokPoolLogin())
		} finally {
			setStarting(false)
		}
	}

	return (
		<>
			<Button size='sm' variant='secondary' loading={starting} onClick={start}>
				{t('add')}
			</Button>
			<Dialog open={login !== null} onOpenChange={open => !open && setLogin(null)}>
				<DialogPopup>
					<DialogHeader title={t('add')} description={t('addDescription')} />
					{login && (
						<DialogBody className='grid gap-4'>
							<p className='font-mono text-lg tracking-widest'>{login.userCode}</p>
							<a
								href={login.url}
								target='_blank'
								rel='noreferrer'
								className='text-sm underline underline-offset-4'
							>
								{t('open')}
							</a>
							<output className='text-sm text-secondary'>{t('waiting')}</output>
						</DialogBody>
					)}
				</DialogPopup>
			</Dialog>
		</>
	)
}

/**
 * Neither login can call back here: Anthropic shows the code on its own page and OpenAI redirects to
 * a localhost nothing listens on, so the user carries the code (or the whole address) back by hand.
 */
function AddPoolAccount({ provider }: { provider: 'claude' | 'codex' }) {
	const t = useTranslations(`dash.pool.${provider}`)
	const tPool = useTranslations('dash.pool')
	const [login, setLogin] = useState<Awaited<ReturnType<typeof startPoolLogin>> | null>(null)
	const [starting, setStarting] = useState(false)

	async function start() {
		setStarting(true)
		try {
			setLogin(await startPoolLogin({ data: { provider } }))
		} finally {
			setStarting(false)
		}
	}

	return (
		<>
			<Button
				size='sm'
				variant={provider === 'claude' ? undefined : 'secondary'}
				loading={starting}
				onClick={start}
			>
				{t('add')}
			</Button>
			<Dialog open={login !== null} onOpenChange={open => !open && setLogin(null)}>
				<DialogPopup>
					<DialogHeader title={t('add')} description={t('addDescription')} />
					{login && (
						<DialogBody>
							<ActionForm
								action={connectPoolAccount}
								loadingMessage={tPool('connecting')}
								successMessage={tPool('connected')}
								errorMessage={t('connectFailed')}
								onSuccess={() => setLogin(null)}
								className='grid gap-5'
							>
								<a
									href={login.url}
									target='_blank'
									rel='noreferrer'
									className='text-sm underline underline-offset-4'
								>
									{t('open')}
								</a>
								<input type='hidden' name='provider' value={provider} />
								<input type='hidden' name='state' value={login.state} />
								<input type='hidden' name='verifier' value={login.verifier} />
								<Input name='code' label={t('code')} required autoComplete='off' spellCheck={false} />
								<Button type='submit' className='justify-self-end'>
									{tPool('connect')}
								</Button>
							</ActionForm>
						</DialogBody>
					)}
				</DialogPopup>
			</Dialog>
		</>
	)
}
