import { useEffect } from 'react'
import { Button } from '@rokartur/ui/button'
import {
	EmptyStateActions,
	EmptyStateBody,
	EmptyStateDescription,
	EmptyStateIcon,
	EmptyStateRoot,
	EmptyStateTitle,
} from '@rokartur/ui/empty-state'
import { SkeletonPlaceholder } from '@rokartur/ui/skeleton'
import { IconAlertTriangle } from '@tabler/icons-react'
import type { ErrorComponentProps } from '@tanstack/react-router'
import { createRouter, Link, useRouterState } from '@tanstack/react-router'
import { useTranslations } from 'use-intl'
import { SiteFooter } from '@/components/site-footer'
import { SiteHeader } from '@/components/site-header'
import { buttonClassName } from '@/lib/link-button'
import { routeTree } from './routeTree.gen'

export const router = createRouter({
	routeTree,
	scrollRestoration: true,
	// Dashboard data is live usage; refetch on every navigation rather than
	// serving a stale loader result.
	defaultPreload: 'intent',
	defaultStaleTime: 0,
	defaultErrorComponent: RouteError,
	defaultPendingComponent: RoutePending,
	defaultNotFoundComponent: RouteNotFound,
})

declare module '@tanstack/react-router' {
	interface Register {
		router: typeof router
	}
}

/** A dropped connection surfaces as `TypeError: Failed to fetch` from the
 *  API client, with no status to key off. */
const isFetchFailure = (error: unknown) => error instanceof TypeError && error.message.toLowerCase().includes('fetch')

/** One boundary for the whole app: the root shell always renders, so a failed
 *  loader or render lands here instead of on an unstyled error screen. */
function RouteError({ error, reset }: ErrorComponentProps) {
	const t = useTranslations('common.error')
	useEffect(() => {
		console.error(error)
	}, [error])

	const transient = isFetchFailure(error)
	useEffect(() => {
		if (!transient) {
			return
		}
		// Switching wifi/VPN or waking from sleep aborts in-flight loader fetches
		// (ERR_NETWORK_CHANGED). Retry instead of parking the page on an error card.
		const id = navigator.onLine ? setTimeout(reset, 2000) : undefined
		window.addEventListener('online', reset)
		return () => {
			clearTimeout(id)
			window.removeEventListener('online', reset)
		}
	}, [transient, reset])

	return (
		<EmptyStateRoot>
			<EmptyStateIcon>
				<IconAlertTriangle />
			</EmptyStateIcon>
			<EmptyStateBody>
				<EmptyStateTitle>{t('title')}</EmptyStateTitle>
				<EmptyStateDescription>{t('description')}</EmptyStateDescription>
			</EmptyStateBody>
			<EmptyStateActions>
				<Button onClick={reset}>{t('retry')}</Button>
			</EmptyStateActions>
		</EmptyStateRoot>
	)
}

/** Unknown URL, or a route that threw notFound(). Public-page frame, and the
 *  failure itself reported the way the collector would report it. */
function RouteNotFound() {
	const t = useTranslations('common.notFound')
	const pathname = useRouterState({ select: s => s.location.pathname })

	return (
		<div className='flex flex-1 flex-col bg-background text-foreground'>
			<SiteHeader />
			<div className='mx-auto flex w-full max-w-7xl flex-1 flex-col px-6'>
				<main className='flex flex-1 items-center justify-center py-20'>
					<div className='w-full max-w-xl'>
						<div className='overflow-hidden rounded-control border border-border font-mono text-xs'>
							<div className='flex items-center justify-between border-b border-border px-3.5 py-2 text-[11px] tracking-[0.06em] text-secondary/70'>
								<span>USAGEFLEET</span>
								<span>404</span>
							</div>
							<div className='px-3.5 py-3.5 leading-relaxed'>
								<p className='break-all'>
									<span className='text-secondary/60'>$</span> usagefleet open {pathname}
								</p>
								<dl className='mt-2 grid grid-cols-[8rem_1fr] text-secondary'>
									<dt>{t('resolving')}</dt>
									<dd className='text-danger'>{t('notFound')}</dd>
									<dt>{t('status')}</dt>
									<dd className='text-danger'>404</dd>
									<dt>{t('devicesLabel')}</dt>
									<dd>{t('devices')}</dd>
									<dt>{t('usageLabel')}</dt>
									<dd>{t('usage')}</dd>
								</dl>
							</div>
						</div>
						<h1 className='mt-7 text-2xl font-medium tracking-[-0.035em]'>{t('title')}</h1>
						<p className='mt-2.5 text-sm leading-relaxed text-secondary'>{t('lead')}</p>
						<div className='mt-6 flex flex-wrap gap-3'>
							<Link to='/dashboard' className={buttonClassName()}>
								{t('goToDashboard')}
							</Link>
							<Link to='/' className={buttonClassName({ variant: 'ghost' })}>
								{t('home')}
							</Link>
						</div>
					</div>
				</main>
				<SiteFooter />
			</div>
		</div>
	)
}

/** Shown once a loader outruns defaultPendingMs. */
function RoutePending() {
	const t = useTranslations('common')

	return <SkeletonPlaceholder label={t('loading')} lines={6} />
}
