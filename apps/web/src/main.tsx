import { StrictMode } from 'react'
import { RouterProvider } from '@tanstack/react-router'
import { detectLocale } from '@usagefleet/shared/i18n'
import { createRoot } from 'react-dom/client'
import { router } from './router'

document.documentElement.lang = detectLocale()
// React renders the page's own <title>; a second one would win, being first in <head>.
document.querySelector('title[data-static]')?.remove()

const root = document.querySelector('#root')
if (!root) {
	throw new Error('index.html lost its #root element')
}
createRoot(root).render(
	<StrictMode>
		<RouterProvider router={router} />
	</StrictMode>,
)
