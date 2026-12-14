import type { ReactNode } from 'react'
import { useToastStack } from '@rokartur/ui/toast-stack'
import {
	UserMenuHeader,
	UserMenuItemIcon,
	UserMenuItemLabel,
	UserMenuPanel,
	UserMenuPreferences,
	UserMenuRoot,
	UserMenuSeparator,
	UserMenuSignOut,
	UserMenuTrigger,
	useUserMenu,
} from '@rokartur/ui/user-menu'
import {
	IconChartBar,
	IconDevices,
	IconHistory,
	IconLayoutDashboard,
	IconShieldCheck,
	IconUser,
} from '@tabler/icons-react'
import type { Icon as TablerIcon } from '@tabler/icons-react'
import { Link, useRouter, useRouterState } from '@tanstack/react-router'
import { useTheme } from 'next-themes'
import { useTranslations } from 'use-intl'
import { UsageFleetMark } from '@/components/usage-fleet-mark'
import { signOut } from '@/lib/auth-client'
import { toastPromise } from '@/lib/toast'

// `key` indexes common.nav, so a label never gets written twice. Kept literal
// (no widening annotation) so a typo fails the `t()` call at compile time.
const NAV = [
	{ group: 'groupUsage', href: '/dashboard', key: 'dashboard', Icon: IconLayoutDashboard },
	{ group: 'groupUsage', href: '/history', key: 'history', Icon: IconChartBar },
	{ group: 'groupUsage', href: '/windows', key: 'windows', Icon: IconHistory },
	{ group: 'groupManage', href: '/fleet', key: 'fleet', Icon: IconDevices },
	{ group: 'groupManage', href: '/account', key: 'account', Icon: IconUser },
	// Rendered only for ADMIN_EMAILS accounts, but listed here unconditionally so
	// the page title can name the page it is on.
	{ group: 'groupManage', href: '/admin', key: 'admin', Icon: IconShieldCheck },
] as const satisfies { group: string; href: string; key: string; Icon: TablerIcon }[]
const GROUPS = ['groupUsage', 'groupManage'] as const

const navLink =
	'flex h-8 shrink-0 items-center gap-2.5 rounded-[8px] px-2 text-sm text-secondary transition-colors duration-(--duration-fast) ease-(--ease-standard) hover:bg-(--surface-muted) hover:text-foreground data-[status=active]:bg-(--surface-muted) data-[status=active]:font-medium data-[status=active]:text-foreground motion-reduce:transition-none'

/** A sidebar from 1024px up, its links under two headings; below it the same column lies down as a top bar of icons. */
export function AppShell({
	email,
	isAdmin,
	viewer,
	children,
}: {
	email: string
	isAdmin: boolean
	viewer: boolean
	children: ReactNode
}) {
	const t = useTranslations('common')
	const pathname = useRouterState({ select: state => state.location.pathname })
	// A viewer shares its login, so the page that changes the password is not offered.
	const links = NAV.filter(n => (isAdmin || n.href !== '/admin') && !(viewer && n.href === '/account'))
	const page = t(`nav.${NAV.find(n => pathname.startsWith(n.href))?.key ?? 'dashboard'}`)

	return (
		<div className='min-h-dvh lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]'>
			<aside className='sticky top-0 z-20 flex h-13 items-center gap-2 border-b bg-background/85 px-3 backdrop-blur md:px-4 lg:h-dvh lg:flex-col lg:items-stretch lg:gap-0 lg:border-r lg:border-b-0 lg:bg-background lg:p-0 lg:backdrop-blur-none'>
				<Link
					to='/dashboard'
					className='font-semibold flex shrink-0 items-center gap-2.5 px-1 font-display text-sm lg:h-13 lg:border-b lg:px-4'
				>
					<span className='grid size-[26px] place-items-center rounded-[8px] bg-foreground text-background'>
						<UsageFleetMark className='size-[14px]' />
					</span>
					<span className='max-sm:sr-only'>UsageFleet</span>
				</Link>
				<nav
					aria-label={t('nav.label')}
					className='flex min-w-0 flex-1 gap-0.5 overflow-x-auto lg:flex-col lg:gap-5 lg:overflow-y-auto lg:px-3 lg:py-4'
				>
					{GROUPS.map(group => (
						<div key={group} className='contents lg:flex lg:flex-col lg:gap-0.5'>
							<p className='px-2 pb-1 text-xs text-(--text-muted) max-lg:hidden'>{t(`nav.${group}`)}</p>
							{links
								.filter(n => n.group === group)
								.map(({ href, key, Icon }) => (
									<Link key={href} to={href} className={navLink} title={t(`nav.${key}`)}>
										<Icon size={16} stroke={1.75} aria-hidden className='shrink-0' />
										<span className='max-lg:sr-only'>{t(`nav.${key}`)}</span>
									</Link>
								))}
						</div>
					))}
				</nav>
				<div className='shrink-0 lg:border-t lg:p-3'>
					<AccountMenu email={email} />
				</div>
			</aside>
			<div className='flex min-w-0 flex-col'>
				{/* The title bar stays put on a wide screen; on a narrow one the icon bar above already does. */}
				<header className='z-10 flex h-13 shrink-0 items-center border-b bg-background/85 px-4 backdrop-blur md:px-6 lg:sticky lg:top-0'>
					<h1 className='font-display text-sm font-medium'>{page}</h1>
				</header>
				<main className='mx-auto flex w-full max-w-[104rem] min-w-0 flex-col gap-4 p-4 md:p-6'>{children}</main>
			</div>
		</div>
	)
}

function AccountMenu({ email }: { email: string }) {
	const t = useTranslations('common')
	const router = useRouter()
	const toast = useToastStack()
	const { theme, setTheme } = useTheme()

	async function signOutAndLeave() {
		const request = (async () => {
			const result = await signOut()
			if (result.error) {
				throw new Error('Sign out failed')
			}
		})()
		try {
			await toastPromise(toast, request, {
				error: { description: t('user.signOutFailedHint'), title: t('user.signOutFailed') },
				loading: { title: t('user.signingOut') },
				success: { title: t('user.signedOut') },
			})
		} catch {
			// Keep the existing best-effort redirect; the toast reports the failure.
		} finally {
			await router.invalidate()
			await router.navigate({ to: '/login' })
		}
	}

	return (
		<UserMenuRoot
			user={{ name: email, email }}
			theme={theme === 'light' || theme === 'dark' ? theme : 'system'}
			onThemeChange={setTheme}
			onSignOut={signOutAndLeave}
		>
			<UserMenuTrigger showName className='lg:w-full' />
			<UserMenuPanel>
				<UserMenuHeader />
				<UserMenuPreferences />
				<UserMenuSeparator />
				<UserMenuSignOut>
					<UserMenuItemIcon />
					<SignOutLabel />
				</UserMenuSignOut>
			</UserMenuPanel>
		</UserMenuRoot>
	)
}

function SignOutLabel() {
	const t = useTranslations('common.user')
	const { signingOut } = useUserMenu().state
	return <UserMenuItemLabel>{signingOut ? t('signingOut') : t('signOut')}</UserMenuItemLabel>
}
