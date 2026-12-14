import { useState } from 'react'
import { Button } from '@rokartur/ui/button'
import { Dialog, DialogBody, DialogHeader, DialogPopup } from '@rokartur/ui/dialog'
import { Input } from '@rokartur/ui/input'
import { formatPct } from '@usagefleet/shared/format'
import { useLocale, useTranslations } from 'use-intl'
import { ActionForm } from '@/components/ActionForm'
import { clockLabel } from '@/components/ResetCountdown'
import { useMounted } from '@/hooks/use-mounted'
import { connectPoolAccount, disconnectPoolAccount, startPoolLogin } from '@/lib/actions'

interface Windows {
	fiveHourPct: number
	sevenDayPct: number
}

export interface PoolView {
	accounts: (Windows & { id: string; name: string; resetsAt: string | null })[]
	used: Windows
	canAdd: boolean
}

/** The Claude accounts the pool serves from, each with Anthropic's own percentages, and their sum. */
export function PoolAccounts({ pool }: { pool: PoolView }) {
	const t = useTranslations('dash.pool')
	const locale = useLocale()
	// The reset clock is in the viewer's timezone, which the server does not share.
	const mounted = useMounted()
	const capacity = formatPct(pool.accounts.length * 100)

	return (
		<div>
			<div className='flex flex-col divide-y border-y'>
				{pool.accounts.length === 0 && <p className='py-3 text-sm text-secondary'>{t('empty')}</p>}
				{pool.accounts.map(account => {
					const clock = mounted ? clockLabel(account.resetsAt, locale) : null
					return (
						<ActionForm
							key={account.id}
							action={disconnectPoolAccount}
							loadingMessage={t('disconnecting')}
							successMessage={t('disconnected')}
							className='flex items-center justify-between gap-4 py-3'
						>
							<input type='hidden' name='accountId' value={account.id} />
							<div className='min-w-0'>
								<div className='truncate'>{account.name}</div>
								<div className='text-xs text-secondary tabular-nums'>
									{t('windows', {
										fiveHour: formatPct(account.fiveHourPct),
										sevenDay: formatPct(account.sevenDayPct),
									})}
									{clock && ` · ${t('reset', { clock })}`}
								</div>
							</div>
							<Button type='submit' variant='secondary' size='sm'>
								{t('disconnect')}
							</Button>
						</ActionForm>
					)
				})}
			</div>
			<div className='mt-4 flex flex-wrap items-center justify-between gap-3'>
				<span className='text-xs text-secondary tabular-nums'>
					{pool.accounts.length > 0 &&
						t('total', {
							capacity,
							fiveHour: formatPct(pool.used.fiveHourPct),
							sevenDay: formatPct(pool.used.sevenDayPct),
						})}
				</span>
				{pool.canAdd && <AddPoolAccount />}
			</div>
		</div>
	)
}

/** Anthropic shows the code on its own page, so the user carries it back here by hand. */
function AddPoolAccount() {
	const t = useTranslations('dash.pool')
	const [login, setLogin] = useState<Awaited<ReturnType<typeof startPoolLogin>> | null>(null)
	const [starting, setStarting] = useState(false)

	async function start() {
		setStarting(true)
		try {
			setLogin(await startPoolLogin())
		} finally {
			setStarting(false)
		}
	}

	return (
		<>
			<Button size='sm' loading={starting} onClick={start}>
				{t('add')}
			</Button>
			<Dialog open={login !== null} onOpenChange={open => !open && setLogin(null)}>
				<DialogPopup>
					<DialogHeader title={t('add')} description={t('addDescription')} />
					{login && (
						<DialogBody>
							<ActionForm
								action={connectPoolAccount}
								loadingMessage={t('connecting')}
								successMessage={t('connected')}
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
									{t('openClaude')}
								</a>
								<input type='hidden' name='state' value={login.state} />
								<input type='hidden' name='verifier' value={login.verifier} />
								<Input name='code' label={t('code')} required autoComplete='off' spellCheck={false} />
								<Button type='submit' className='justify-self-end'>
									{t('connect')}
								</Button>
							</ActionForm>
						</DialogBody>
					)}
				</DialogPopup>
			</Dialog>
		</>
	)
}
