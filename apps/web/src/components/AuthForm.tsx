import type { FormEvent } from 'react'
import { useState } from 'react'
import { AlertContent, AlertIcon, AlertRoot, AlertTitle } from '@rokartur/ui/alert'
import { Button } from '@rokartur/ui/button'
import { Input } from '@rokartur/ui/input'
import {
	PasswordFieldControl,
	PasswordFieldInput,
	PasswordFieldLabel,
	PasswordFieldRoot,
	PasswordFieldToggle,
} from '@rokartur/ui/password-field'
import { useRouter } from '@tanstack/react-router'
import { useTranslations } from 'use-intl'
import { signIn, signUp } from '@/lib/auth-client'

/** Credentials, the only way in. Signing in takes either the email or the
 *  username; signing up (where the server allows it) sets both. */
export function AuthForm({ mode }: { mode: 'login' | 'signup' }) {
	const t = useTranslations('auth.form')
	const router = useRouter()
	const [error, setError] = useState<string | null>(null)
	const [pending, setPending] = useState(false)
	const isSignup = mode === 'signup'

	async function onSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault()
		setPending(true)
		setError(null)
		const form = new FormData(event.currentTarget)
		const password = String(form.get('password'))

		if (isSignup) {
			const email = String(form.get('email'))
			const username = String(form.get('username'))
			const name = String(form.get('name') ?? '')
			const { error } = await signUp.email({ email, password, username, name: name || username })
			if (error) {
				setPending(false)
				setError(
					error.code === 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL'
						? t('emailTaken')
						: (error.message ?? t('genericError')),
				)
				return
			}
			await enterDashboard()
			return
		}

		// The username validator rejects '@', so an identifier containing one can
		// only be an email address: there is no input both lookups could match.
		const identifier = String(form.get('identifier'))
		const { error } = identifier.includes('@')
			? await signIn.email({ email: identifier, password })
			: await signIn.username({ username: identifier, password })

		if (error) {
			setPending(false)
			setError(error.message ?? t('genericError'))
			return
		}
		await enterDashboard()
	}

	async function enterDashboard() {
		// Retired matches keep their loader data, so signing into a second account
		// would re-render the previous one's dashboard while the new loader runs in
		// the background. Dropping them makes the next route load blocking, i.e. the
		// pending skeleton instead of another account's numbers.
		router.clearCache()
		// The session cookie only exists after the sign-in call, so every loader that
		// asked "is anyone signed in?" has to run again before navigating.
		await router.invalidate()
		await router.navigate({ to: '/dashboard' })
	}

	return (
		<form method='post' onSubmit={onSubmit} className='grid gap-5'>
			{isSignup ? (
				<>
					<Input label={t('name')} name='name' autoComplete='name' placeholder={t('namePlaceholder')} />
					{/* Mirrors the server's validator so a typo is caught before the
					    round trip; the server stays the one that decides. */}
					<Input
						label={t('username')}
						name='username'
						required
						minLength={3}
						maxLength={30}
						pattern='[a-zA-Z0-9_.]+'
						title={t('usernameTitle')}
						autoComplete='username'
						placeholder={t('usernamePlaceholder')}
					/>
					<Input
						label={t('email')}
						name='email'
						type='email'
						required
						autoComplete='email'
						placeholder={t('emailPlaceholder')}
					/>
				</>
			) : (
				<Input
					label={t('identifier')}
					name='identifier'
					required
					autoComplete='username'
					placeholder={t('emailPlaceholder')}
				/>
			)}
			<PasswordFieldRoot>
				<PasswordFieldLabel>{t('password')}</PasswordFieldLabel>
				<PasswordFieldControl>
					<PasswordFieldInput
						name='password'
						required
						minLength={8}
						autoComplete={isSignup ? 'new-password' : 'current-password'}
						placeholder={t('passwordPlaceholder')}
					/>
					<PasswordFieldToggle
						messages={{ hidePassword: t('hidePassword'), showPassword: t('showPassword') }}
					/>
				</PasswordFieldControl>
			</PasswordFieldRoot>
			{error && (
				<AlertRoot tone='danger'>
					<AlertIcon />
					<AlertContent>
						<AlertTitle>{error}</AlertTitle>
					</AlertContent>
				</AlertRoot>
			)}
			<Button type='submit' size='lg' loading={pending} className='w-full'>
				{isSignup ? t('createAccount') : t('signInWithPassword')}
			</Button>
		</form>
	)
}
