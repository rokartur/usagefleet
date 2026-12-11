import { useState } from 'react'
import { AlertContent, AlertIcon, AlertRoot, AlertTitle } from '@rokartur/ui/alert'
import { Button } from '@rokartur/ui/button'
import { CardBody, CardDescription, CardRoot, CardSurface, CardTitle } from '@rokartur/ui/card'
import { createFileRoute, redirect } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { useTranslations } from 'use-intl'
import { AuthForm } from '@/components/AuthForm'
import { signupEnabled } from '@/lib/flags'
import { detectLocale } from '@/lib/i18n'
import { getSession } from '@/lib/session'
import { SITE_NAME } from '@/lib/site'
import { MESSAGES } from '@/messages'

/** Signed-in visitors skip the form. ALLOW_SIGNUP is a server-side fact, so
 *  whether the form offers sign-up is resolved on the server too. */
const loginPage = createServerFn().handler(async () => {
	if (await getSession()) {
		throw redirect({ to: '/dashboard' })
	}
	return { signupEnabled: signupEnabled() }
})

/** `error` comes from a URL, so it is not trusted. It is only ever tested for
 *  presence, never rendered: better-auth picks the code and that list is not ours.
 *  A repeated ?error= decodes to an array rather than a string, which is how an
 *  earlier version silently rendered no message at all; take the first entry so
 *  the page degrades to a generic error instead of to silence. */
function validateSearch(search: Record<string, unknown>): { error?: string } {
	const error = Array.isArray(search.error) ? search.error[0] : search.error
	return { error: typeof error === 'string' ? error : undefined }
}

export const Route = createFileRoute('/login')({
	validateSearch,
	loader: () => loginPage(),
	// robots.txt keeps crawlers off the app itself, but this page answers 200 to
	// anyone, and a sign-in form is not a search result worth having.
	head: () => ({
		meta: [
			{ title: `${MESSAGES[detectLocale()].auth.title.login} — ${SITE_NAME}` },
			{ name: 'robots', content: 'noindex, nofollow' },
		],
	}),
	component: LoginPage,
})

function LoginPage() {
	const t = useTranslations('auth.login')
	const { signupEnabled } = Route.useLoaderData()
	const { error } = Route.useSearch()
	const [mode, setMode] = useState<'login' | 'signup'>('login')
	const isSignup = mode === 'signup'
	return (
		<div className='flex flex-1 items-center justify-center p-6'>
			<CardRoot title={isSignup ? t('titleSignup') : t('title')} description={t('description')}>
				<CardSurface className='w-full max-w-sm'>
					<CardBody>
						<CardTitle />
						<CardDescription />
						<div className='mt-6 flex flex-col gap-6'>
							<AuthForm mode={mode} />
							{error && (
								<AlertRoot tone='danger'>
									<AlertIcon />
									<AlertContent>
										<AlertTitle>{t('failed')}</AlertTitle>
									</AlertContent>
								</AlertRoot>
							)}
							{signupEnabled ? (
								<Button
									type='button'
									variant='ghost'
									onClick={() => setMode(isSignup ? 'login' : 'signup')}
								>
									{isSignup ? t('haveAccount') : t('noAccount')}
									<span className='text-foreground underline underline-offset-4'>
										{isSignup ? t('title') : t('createOne')}
									</span>
								</Button>
							) : (
								!error && <p className='text-center text-sm text-secondary'>{t('signupsOff')}</p>
							)}
						</div>
					</CardBody>
				</CardSurface>
			</CardRoot>
		</div>
	)
}
