import { treaty } from '@elysia/eden'
import { notFound, redirect } from '@tanstack/react-router'
import type { App } from '@usagefleet/server'
import { fromJSON } from 'seroval'
import { unsubscribeHere } from '@/lib/push'

/** apps/server's `webModule` content types; see `SEROVAL_JSON` and `PLAIN_JSON` there. */
const SEROVAL_JSON = 'application/x-seroval+json'
const PLAIN_JSON = 'application/x-plain+json'

/** Same-origin Eden client (relative URLs): in development Vite proxies /api to the API server. */
export const api = treaty<App>('', {
	keepDomain: true,
	headers: { accept: `${PLAIN_JSON}, */*` },
	onResponse: async response => {
		const contentType = response.ok ? response.headers.get('content-type') : null
		if (contentType === SEROVAL_JSON) {
			return fromJSON(await response.json())
		}
		if (contentType === PLAIN_JSON) {
			return response.json()
		}
	},
}).api.web

type EdenResult<T> = { data: T; error: null } | { data: null; error: { status: unknown; value: unknown } }

/** The data, or a throw a route can act on: a redirect to /login on 401, to the
 *  dashboard on 403, notFound() on 404, the server's message otherwise. */
export async function unwrap<T>(request: Promise<EdenResult<T>>) {
	const { data, error } = await request
	if (!error) {
		return data
	}
	throw toError(error.status, error.value)
}

/** A FormData action: what `ActionForm` and the confirm buttons call. */
export function formAction(path: `/api/web/${string}`) {
	return async ({ data }: { data: FormData }) => {
		const response = await fetch(path, { body: data, method: 'POST' })
		if (!response.ok) {
			throw toError(response.status, await response.json().catch(() => null))
		}
	}
}

function toError(status: unknown, value: unknown) {
	// Eden reports a network failure as status 503 with the fetch TypeError as its value;
	// rethrown as-is so the error boundary can tell a dropped connection from a real failure.
	if (value instanceof Error) {
		return value
	}
	if (status === 401) {
		// The session is over, so nobody is signed in for this browser's reset pushes to belong to.
		void unsubscribeHere()
		return redirect({ to: '/login' })
	}
	if (status === 403) {
		return redirect({ to: '/dashboard' })
	}
	if (status === 404) {
		return notFound()
	}
	const message =
		typeof value === 'object' && value !== null && 'error' in value && typeof value.error === 'string'
			? value.error
			: `Request failed (${String(status)})`
	return new Error(message)
}
