import { AlertContent, AlertIcon, AlertRoot, AlertTitle } from '@rokartur/ui/alert'
import { Button } from '@rokartur/ui/button'
import {
	PasswordFieldControl,
	PasswordFieldInput,
	PasswordFieldLabel,
	PasswordFieldRoot,
	PasswordFieldToggle,
} from '@rokartur/ui/password-field'
import { createFileRoute } from '@tanstack/react-router'
import type { ApiKeySpend } from '@usagefleet/server'
import { formatUsd } from '@usagefleet/shared/format'
import { useLocale, useTranslations } from 'use-intl'
import { ActionForm } from '@/components/ActionForm'
import { removeAdminKey, saveAdminKey } from '@/lib/actions'
import { api, unwrap } from '@/lib/api'

export const Route = createFileRoute('/_dash/api-keys')({
	loader: () => unwrap(api['api-keys'].get()),
	component: ApiKeysPage,
})

const card = 'rounded-(--radius-surface) border bg-surface p-6'
const EXTENSION_URL = 'https://github.com/rokartur/usagefleet/tree/main/apps/extension'

function ApiKeysPage() {
	const t = useTranslations('dash.apiKeys')
	const { hint, spend, syncedAt, error } = Route.useLoaderData()

	return (
		<div className='flex flex-col gap-6'>
			<section className={`${card} grid gap-4 md:grid-cols-[16rem_minmax(0,1fr)] md:gap-10`}>
				<div>
					<h2 className='text-sm font-medium'>{t('keyLabel')}</h2>
					<p className='mt-1 text-sm text-secondary'>{t('keyLead')}</p>
					{!hint && (
						<p className='mt-2 text-sm text-secondary'>
							{t.rich('extensionLead', {
								link: chunks => (
									<a className='underline' href={EXTENSION_URL} target='_blank' rel='noreferrer'>
										{chunks}
									</a>
								),
							})}
						</p>
					)}
				</div>
				<div className='min-w-0'>{hint ? <ConnectedKey hint={hint} /> : <ConnectKey />}</div>
			</section>

			{error && (
				<AlertRoot tone='danger'>
					<AlertIcon />
					<AlertContent>
						<AlertTitle>{`${t('loadFailed')}: ${error}`}</AlertTitle>
					</AlertContent>
				</AlertRoot>
			)}
			{spend && <SpendTable spend={spend} syncedAt={syncedAt} />}
		</div>
	)
}

function ConnectKey() {
	const t = useTranslations('dash.apiKeys')
	return (
		<ActionForm
			action={saveAdminKey}
			loadingMessage={t('connecting')}
			successMessage={t('connected')}
			errorMessage={t('connectFailed')}
			className='flex flex-col items-start gap-3'
		>
			<PasswordFieldRoot className='w-full'>
				<PasswordFieldLabel>{t('keyLabel')}</PasswordFieldLabel>
				<PasswordFieldControl>
					<PasswordFieldInput
						name='adminKey'
						required
						maxLength={256}
						autoComplete='off'
						placeholder='sk-ant-admin01-...'
					/>
					<PasswordFieldToggle />
				</PasswordFieldControl>
			</PasswordFieldRoot>
			<Button type='submit'>{t('connect')}</Button>
		</ActionForm>
	)
}

function ConnectedKey({ hint }: { hint: string }) {
	const t = useTranslations('dash.apiKeys')
	return (
		<ActionForm
			action={removeAdminKey}
			loadingMessage={t('disconnecting')}
			successMessage={t('disconnected')}
			className='flex items-center justify-between gap-4'
		>
			<span className='text-sm'>{t('connectedHint', { hint })}</span>
			<Button type='submit' variant='secondary' size='sm'>
				{t('disconnect')}
			</Button>
		</ActionForm>
	)
}

function SpendTable({ spend, syncedAt }: { spend: ApiKeySpend; syncedAt: Date | null }) {
	const t = useTranslations('dash.apiKeys')
	const locale = useLocale()
	return (
		<section className={card}>
			<h2 className='text-sm font-medium'>{t('spend')}</h2>
			<p className='mt-1 mb-4 text-sm text-secondary'>{t('spendLead')}</p>
			{spend.rows.length === 0 ? (
				<p className='text-sm text-secondary'>{t('empty')}</p>
			) : (
				<table className='w-full border-collapse text-sm tabular-nums'>
					<thead className='text-xs text-secondary'>
						<tr>
							<th scope='col' className='pb-1 text-left font-normal'>
								{t('key')}
							</th>
							<th scope='col' className='w-24 pb-1 text-right font-normal max-sm:hidden'>
								{t('requests')}
							</th>
							<th scope='col' className='w-24 pb-1 text-right font-normal'>
								{t('spend')}
							</th>
						</tr>
					</thead>
					<tbody>
						{spend.rows.map(row => (
							<tr key={row.id ?? ''} className='border-t'>
								<td className='py-2 pr-3'>
									<div>{row.id ? (row.name ?? t('unknownKey')) : t('noKey')}</div>
									{row.id && (
										<div className='text-xs [overflow-wrap:anywhere] text-secondary'>
											{[row.hint ?? row.id, row.status !== 'active' && row.status]
												.filter(Boolean)
												.join(' · ')}
										</div>
									)}
								</td>
								<td className='py-2 text-right max-sm:hidden'>
									{row.requests?.toLocaleString(locale) ?? '-'}
								</td>
								<td className='py-2 text-right'>{formatUsd(row.usd)}</td>
							</tr>
						))}
					</tbody>
					<tfoot>
						<tr className='border-t font-medium'>
							<th scope='row' className='py-2 text-left font-medium'>
								{t('total')}
							</th>
							<td className='py-2 text-right max-sm:hidden'>
								<span className='sr-only'>{t('requests')}</span>
							</td>
							<td className='py-2 text-right'>{formatUsd(spend.totalUsd)}</td>
						</tr>
					</tfoot>
				</table>
			)}
			{spend.refreshedAt && (
				<p className='mt-4 text-xs text-secondary'>
					{t('refreshed', {
						at: `${new Date(spend.refreshedAt).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })} UTC`,
					})}
				</p>
			)}
			{syncedAt && (
				<p className='mt-1 text-xs text-secondary'>
					{t('synced', {
						at: `${syncedAt.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })} UTC`,
					})}
				</p>
			)}
		</section>
	)
}
