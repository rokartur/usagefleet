/** Canonical origin of this deployment, without a trailing slash.
 *
 *  On the server it comes from BETTER_AUTH_URL, the same value OAuth callbacks
 *  are built from, so links can't drift from the domain the app actually
 *  answers on. In the browser the current origin is already the truth.
 */
export function siteUrl(): string {
	const origin =
		typeof window === 'undefined'
			? (process.env.BETTER_AUTH_URL ?? 'http://localhost:3000')
			: window.location.origin
	return origin.replace(/\/+$/, '')
}

export const SITE_NAME = 'UsageFleet'

/** Where the project lives in public. */
export const REPO_URL = 'https://github.com/rokartur/usagefleet'

export const PACKAGE_URL = 'https://www.npmjs.com/package/@usagefleet/cli'
