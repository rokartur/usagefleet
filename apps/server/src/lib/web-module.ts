import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { siteUrl } from '@usagefleet/shared/site'
import { Elysia } from 'elysia'
import { toJSON } from 'seroval'
import { httpError, requireAdmin, requireUser } from './session'

/** Content type the web client's Eden `onResponse` decodes with seroval's `fromJSON`. */
export const SEROVAL_JSON = 'application/x-seroval+json'

/** Content type of an answer that is plain JSON. Not `application/json`: Eden turns date-like
 *  strings of that into Dates, and a usage row's day is one. */
export const PLAIN_JSON = 'application/x-plain+json'

/** Call in a route that returns megabytes of rows without a Date, Map or undefined: seroval takes
 *  ten times as long as JSON on both ends. A tab from before this existed does not accept it and
 *  still gets seroval. */
export function answerPlainJson({ request, set }: { request: Request; set: { headers: Record<string, unknown> } }) {
	if (request.headers.get('accept')?.includes(PLAIN_JSON)) {
		set.headers['content-type'] = PLAIN_JSON
	}
}

/** The session cookie is SameSite=Lax and rides along from a sibling subdomain, so a
 *  cookie-authenticated route answers only requests the app itself made. */
export function assertSameOrigin(request: Request) {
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
		.mapResponse(({ request, responseValue, set }) => {
			if (responseValue instanceof Response) {
				return
			}
			return set.headers['content-type'] === PLAIN_JSON
				? encodedResponse(request, JSON.stringify(responseValue), PLAIN_JSON)
				: encodedResponse(request, JSON.stringify(toJSON(responseValue)), SEROVAL_JSON)
		})
}

/** Under this a body fits one packet and gzip saves no round trip. */
const GZIP_MIN_CHARS = 1024

const gzipOffThread = promisify(gzip)

// Gzipped here: Cloudflare compresses a fixed list of content types, and neither of these is
// on it. The all-time history is megabytes of it, and gzipSync would hold every
// other request for the 50 ms it takes.
async function encodedResponse(request: Request, body: string, contentType: string) {
	const headers = { 'cache-control': 'no-store', 'content-type': contentType, vary: 'accept-encoding' }
	if (body.length < GZIP_MIN_CHARS || !request.headers.get('accept-encoding')?.includes('gzip')) {
		return new Response(body, { headers })
	}
	return new Response(await gzipOffThread(body), { headers: { ...headers, 'content-encoding': 'gzip' } })
}

/** A {@link webModule} whose every route needs a session: 401 otherwise. */
export function userModule<const Prefix extends string>(prefix: Prefix) {
	return webModule(prefix).derive(async ({ request }) => ({ user: await requireUser(request) }))
}

/** A {@link webModule} for ADMIN_EMAILS only: 403 for anyone else. */
export function adminModule<const Prefix extends string>(prefix: Prefix) {
	return webModule(prefix).derive(async ({ request }) => ({ admin: await requireAdmin(request) }))
}
