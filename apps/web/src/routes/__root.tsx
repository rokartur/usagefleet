import { en, UiLocaleProvider } from '@rokartur/ui/locale'
import {
	ToastStackClose,
	ToastStackIcon,
	ToastStackProvider,
	ToastStackText,
	ToastStackViewport,
} from '@rokartur/ui/toast-stack'
/// <reference types="vite/client" />
import { createRootRoute, HeadContent, Outlet } from '@tanstack/react-router'
import { detectLocale } from '@usagefleet/shared/i18n'
import { MESSAGES } from '@usagefleet/shared/messages'
import { SITE_NAME } from '@usagefleet/shared/site'
import { ThemeProvider } from 'next-themes'
import { IntlProvider } from 'use-intl'
import '@/styles/globals.css'

// index.html carries what does not change per page or language: charset, icons,
// theme color and the pre-paint theme script.
export const Route = createRootRoute({
	head: () => ({
		meta: [{ title: SITE_NAME }],
	}),
	component: RootLayout,
})

function RootLayout() {
	const locale = detectLocale()
	return (
		<IntlProvider locale={locale} messages={MESSAGES[locale]} timeZone='UTC'>
			<HeadContent />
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
						<Outlet />
						<ToastStackViewport>
							<ToastStackIcon />
							<ToastStackText />
							<ToastStackClose />
						</ToastStackViewport>
					</ToastStackProvider>
				</UiLocaleProvider>
			</ThemeProvider>
		</IntlProvider>
	)
}
