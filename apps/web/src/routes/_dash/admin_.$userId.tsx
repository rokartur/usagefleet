import { createFileRoute, Link } from '@tanstack/react-router'
import { useTranslations } from 'use-intl'
import { AutoRefresh } from '@/components/AutoRefresh'
import { Cockpit } from '@/components/dashboard/Cockpit'
import { UsageExplorer } from '@/components/dashboard/UsageExplorer'
import { PastWindows } from '@/components/dashboard/WindowHistory'
import { api, unwrap } from '@/lib/api'

/** `?compare=<userId>` puts a second user's dashboard beside the first. */
function validateSearch(search: Record<string, unknown>): { compare?: string } {
	return { compare: typeof search.compare === 'string' ? search.compare : undefined }
}

export const Route = createFileRoute('/_dash/admin_/$userId')({
	validateSearch,
	loaderDeps: ({ search }) => ({ compare: search.compare }),
	loader: ({ params, deps }) =>
		Promise.all(
			[params.userId, deps.compare]
				.filter(id => id !== undefined)
				.map(userId => unwrap(api.admin.users({ userId }).get())),
		),
	component: AdminUserPage,
})

function AdminUserPage() {
	const t = useTranslations('dash.admin.user')
	const views = Route.useLoaderData()
	return (
		<>
			<Link to='/admin' className='text-sm text-secondary underline underline-offset-2'>
				{t('back')}
			</Link>
			{/* The loader is this page's only feed: a frozen snapshot would mark every device offline 15 min in. */}
			<AutoRefresh intervalMs={60_000} />
			<div className={views.length > 1 ? 'grid items-start gap-6 lg:grid-cols-2' : undefined}>
				{views.map(({ id, email, accounts, history }) => (
					<section key={id} className='flex min-w-0 flex-col gap-4'>
						<p className='text-sm text-secondary'>
							{t.rich('viewing', {
								email,
								mark: chunks => <span className='text-foreground'>{chunks}</span>,
							})}
						</p>
						{/* poll off: /api/dashboard answers for the viewer, not this user. */}
						<Cockpit
							accounts={accounts.map(a => a.dash)}
							setup={null}
							poll={false}
							history={history}
							notConnected={<p className='text-sm text-secondary'>{t('noUsage')}</p>}
						>
							{/* One page here, not three: the history and the windows sit under the live cards. */}
							{history.rows.length > 0 && <UsageExplorer history={history} />}
							<PastWindows
								accounts={accounts.map(a => a.dash)}
								windows={accounts.map(a => ({ accountId: a.dash.accountId, windows: a.windows }))}
							/>
						</Cockpit>
					</section>
				))}
			</div>
		</>
	)
}
