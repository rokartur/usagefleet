// The one subset any page here actually renders. Imported for its URL so the
// preload below points at the same hashed asset the @font-face rule requests.
import interLatin from '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url'
import { en, UiLocaleProvider } from '@rokartur/ui/locale'
import {
	ToastStackClose,
	ToastStackIcon,
	ToastStackProvider,
	ToastStackText,
	ToastStackViewport,
} from '@rokartur/ui/toast-stack'
/// <reference types="vite/client" />
import { createRootRoute, HeadContent, Scripts } from '@tanstack/react-router'
import { ThemeProvider } from 'next-themes'
import { IntlProvider } from 'use-intl'
import { detectLocale } from '@/lib/i18n'
import { SITE_NAME, siteUrl } from '@/lib/site'
import { MESSAGES } from '@/messages'
import '@/styles/globals.css'

/** Applies the stored theme before the first paint. next-themes injects the
 *  same logic, but at the top of <body>, which is late enough that a refresh
 *  flashes the light palette. Mirrors the ThemeProvider props below: storage
 *  key "theme", data-theme attribute, dark default. */
const THEME_SCRIPT = `try{var t=localStorage.getItem("theme")||"dark";var d=t==="dark"||(t==="system"&&matchMedia("(prefers-color-scheme: dark)").matches);var e=document.documentElement;e.dataset.theme=d?"dark":"light";e.style.colorScheme=d?"dark":"light"}catch(_){}`

export const Route = createRootRoute({
	head: () => ({
		meta: [
			{ charSet: 'utf-8' },
			{ name: 'viewport', content: 'width=device-width, initial-scale=1' },
			{ title: SITE_NAME },
			{ name: 'description', content: MESSAGES[detectLocale()].common.siteDescription },
			// Browser chrome follows the same two backgrounds the app paints.
			{
				name: 'theme-color',
				content: '#ffffff',
				media: '(prefers-color-scheme: light)',
			},
			{
				name: 'theme-color',
				content: '#0b0b0b',
				media: '(prefers-color-scheme: dark)',
			},
			// Defaults for every page; the landing route overrides the ones that
			// describe the page itself (title, description, canonical URL).
			{ property: 'og:site_name', content: SITE_NAME },
			{ property: 'og:type', content: 'website' },
			{ property: 'og:title', content: SITE_NAME },
			{ property: 'og:description', content: MESSAGES[detectLocale()].common.siteDescription },
			// The README banner at link-preview size. Absolute, because every
			// scraper resolves og:image against nothing.
			{ property: 'og:image', content: `${siteUrl()}/og.png` },
			{ property: 'og:image:width', content: '1200' },
			{ property: 'og:image:height', content: '630' },
			{ property: 'og:image:alt', content: SITE_NAME },
			{ name: 'twitter:card', content: 'summary_large_image' },
			{ name: 'twitter:image', content: `${siteUrl()}/og.png` },
		],
		links: [
			{ rel: 'icon', href: '/favicon.ico', sizes: '16x16 32x32 48x48' },
			{ rel: 'apple-touch-icon', href: '/apple-touch-icon.png' },
			// Starts the font fetch with the stylesheet instead of after it, so text
			// paints in Inter rather than swapping out of the fallback mid-load.
			{
				rel: 'preload',
				as: 'font',
				type: 'font/woff2',
				href: interLatin,
				crossOrigin: 'anonymous',
			},
		],
		// /_vx/script.js is Vexdock analytics, served first-party by the proxy in front of this app.
		scripts: [{ children: THEME_SCRIPT }, { src: '/_vx/script.js', defer: true }],
	}),
	shellComponent: RootDocument,
})

function RootDocument({ children }: { children: React.ReactNode }) {
	const locale = detectLocale()
	return (
		// suppressHydrationWarning: next-themes writes data-theme on <html>
		// before hydration, so the server markup intentionally differs.
		<html lang={locale} suppressHydrationWarning className='h-full antialiased'>
			<head>
				<HeadContent />
			</head>
			<body className='flex min-h-full flex-col bg-background font-sans text-foreground'>
				<IntlProvider locale={locale} messages={MESSAGES[locale]} timeZone='UTC'>
					<ThemeProvider attribute='data-theme' defaultTheme='dark' enableSystem>
						<UiLocaleProvider
							locale={locale}
							timeZone='UTC'
							messages={{
								...en,
								copyButton: {
									...en.copyButton,
									copied: MESSAGES[locale].common.copied,
									failed: MESSAGES[locale].common.copyFailed,
								},
							}}
						>
							<ToastStackProvider>
								{children}
								<ToastStackViewport>
									<ToastStackIcon />
									<ToastStackText />
									<ToastStackClose />
								</ToastStackViewport>
							</ToastStackProvider>
						</UiLocaleProvider>
					</ThemeProvider>
				</IntlProvider>
				<Scripts />
			</body>
		</html>
	)
}
