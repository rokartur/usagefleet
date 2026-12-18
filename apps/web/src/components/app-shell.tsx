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
import { dropPushSubscription } from '@/lib/actions'
import { signOut } from '@/lib/auth-client'
import { toastPromise } from '@/lib/toast'

// `key` indexes common.nav, so a label never gets written twice. Kept literal
// (no widening annotation) so a typo fails the `t()` call at compile time.
const NAV = [
	{ href: '/dashboard', key: 'dashboard', Icon: IconLayoutDashboard },
	{ href: '/history', key: 'history', Icon: IconChartBar },
	{ href: '/windows', key: 'windows', Icon: IconHistory },
	{ href: '/fleet', key: 'fleet', Icon: IconDevices },
	{ href: '/account', key: 'account', Icon: IconUser },
	// Rendered only for ADMIN_EMAILS accounts, but listed here unconditionally so
	// the page title can name the page it is on.
	{ href: '/admin', key: 'admin', Icon: IconShieldCheck },
] as const satisfies { href: string; key: string; Icon: TablerIcon }[]

const navLink =
	'flex h-8 shrink-0 items-center gap-2 rounded-control px-2.5 text-sm text-secondary transition-colors duration-(--duration-fast) ease-(--ease-standard) hover:bg-surface-muted hover:text-foreground data-[status=active]:bg-surface-muted data-[status=active]:font-medium data-[status=active]:text-foreground motion-reduce:transition-none'

/** One bar across the top, so the tables below get the whole width. Below 1024px the links shrink to icons. */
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
		<div className='min-h-dvh'>
			<header className='sticky top-0 z-20 flex h-13 items-center gap-2 border-b border-border bg-background/85 px-3 backdrop-blur-md md:gap-6 md:px-5'>
				<Link
					to='/dashboard'
					className='font-semibold flex shrink-0 items-center gap-2.5 px-1 font-display text-sm'
				>
					<span className='grid size-[26px] place-items-center rounded-control bg-accent text-accent-foreground'>
						<UsageFleetMark className='size-[14px]' />
					</span>
					<span className='max-md:sr-only'>UsageFleet</span>
				</Link>
				<nav aria-label={t('nav.label')} className='flex min-w-0 flex-1 gap-0.5 overflow-x-auto'>
					{links.map(({ href, key, Icon }) => (
						<Link key={href} to={href} className={navLink} title={t(`nav.${key}`)}>
							<Icon size={16} stroke={1.75} aria-hidden className='shrink-0 lg:hidden' />
							<span className='max-lg:sr-only'>{t(`nav.${key}`)}</span>
						</Link>
					))}
				</nav>
				<AccountMenu email={email} />
			</header>
			{/* The active link already names the page; the heading is for screen readers. */}
			<main className='mx-auto flex w-full max-w-[104rem] min-w-0 flex-col gap-4 p-4 md:p-6'>
				<h1 className='sr-only'>{page}</h1>
				{children}
			</main>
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
			// While the session can still delete it: this browser's reset pushes belong to the account
			// signing out, and would otherwise keep arriving for whoever uses the browser next.
			await dropPushSubscription().catch(() => null)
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
			<UserMenuTrigger showName />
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
