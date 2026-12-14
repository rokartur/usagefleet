import { siteUrl } from '@usagefleet/shared/site'
import { Elysia } from 'elysia'
import { toJSON } from 'seroval'
import { httpError, requireAdmin, requireUser } from './session'

/** Content type the web client's Eden `onResponse` decodes with seroval's `fromJSON`. */
export const SEROVAL_JSON = 'application/x-seroval+json'

/** The session cookie is SameSite=Lax and rides along from a sibling subdomain, so a
 *  cookie-authenticated route answers only requests the app itself made. */
function assertSameOrigin(request: Request) {
	const site = request.headers.get('sec-fetch-site')
	if (site !== null) {
		if (site !== 'same-origin') {
			throw httpError(403, 'Cross-origin request')
		}
		return
	}
	const origin = request.headers.get('origin')
	if (origin !== siteUrl() && origin !== new URL(request.url).origin) {
		throw httpError(403, 'Cross-origin request')
	}
}

/** Routes the web client calls. Responses go out through seroval, so a Date, Map or
 *  undefined reaches the browser as itself and Eden's inferred types stay true. */
export function webModule<const Prefix extends string>(prefix: Prefix) {
	return new Elysia<Prefix>({ prefix })
		.onBeforeHandle(({ request }) => assertSameOrigin(request))
		.mapResponse(({ responseValue }) => {
			if (responseValue instanceof Response) {
				return
			}
			return Response.json(toJSON(responseValue), {
				headers: { 'cache-control': 'no-store', 'content-type': SEROVAL_JSON },
			})
		})
}

/** A {@link webModule} whose every route needs a session: 401 otherwise. */
export function userModule<const Prefix extends string>(prefix: Prefix) {
	return webModule(prefix).derive(async ({ request }) => ({ user: await requireUser(request) }))
}

/** A {@link webModule} for ADMIN_EMAILS only: 403 for anyone else. */
export function adminModule<const Prefix extends string>(prefix: Prefix) {
	return webModule(prefix).derive(async ({ request }) => ({ admin: await requireAdmin(request) }))
}
