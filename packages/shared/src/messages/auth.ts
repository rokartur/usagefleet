/** Sign-in and sign-up: everything a visitor reads before they
 *  have an account. The error strings here are the most-read text in the
 *  product, because they are what a failed attempt leaves on screen. */
const en = {
	form: {
		createAccount: 'Create account',
		email: 'Email',
		emailPlaceholder: 'you@example.com',
		emailTaken: 'An account with this email already exists. Sign in instead.',
		genericError: 'Something went wrong. Try again.',
		hidePassword: 'Hide password',
		identifier: 'Email or username',
		name: 'Name',
		namePlaceholder: 'Your name',
		password: 'Password',
		passwordPlaceholder: 'At least 8 characters',
		showPassword: 'Show password',
		signInWithPassword: 'Sign in',
		username: 'Username',
		usernamePlaceholder: 'yourname',
		usernameTitle: 'Letters, digits, dots and underscores',
	},
	login: {
		createOne: 'Create one',
		description: 'Track usage across groups and devices.',
		failed: 'Sign-in failed. Try again.',
		haveAccount: 'Already have an account? ',
		noAccount: 'No account? ',
		signupsOff: 'Accounts on this server are created by its admin.',
		title: 'Sign in',
		titleSignup: 'Create account',
	},
	title: { login: 'Sign in' },
}

const pl: typeof en = {
	form: {
		createAccount: 'Załóż konto',
		email: 'E-mail',
		emailPlaceholder: 'ty@przyklad.pl',
		emailTaken: 'Konto z tym adresem e-mail już istnieje. Zaloguj się.',
		genericError: 'Coś poszło nie tak. Spróbuj ponownie.',
		hidePassword: 'Ukryj hasło',
		identifier: 'E-mail lub nazwa użytkownika',
		name: 'Imię',
		namePlaceholder: 'Twoje imię',
		password: 'Hasło',
		passwordPlaceholder: 'Co najmniej 8 znaków',
		showPassword: 'Pokaż hasło',
		signInWithPassword: 'Zaloguj się',
		username: 'Nazwa użytkownika',
		usernamePlaceholder: 'twojanazwa',
		usernameTitle: 'Litery, cyfry, kropki i podkreślniki',
	},
	login: {
		createOne: 'Załóż konto',
		description: 'Śledź zużycie w grupach i na urządzeniach.',
		failed: 'Logowanie się nie powiodło. Spróbuj ponownie.',
		haveAccount: 'Masz już konto? ',
		noAccount: 'Nie masz konta? ',
		signupsOff: 'Konta na tym serwerze zakłada jego administrator.',
		title: 'Zaloguj się',
		titleSignup: 'Załóż konto',
	},
	title: { login: 'Zaloguj się' },
}

export const auth = { en, pl }
