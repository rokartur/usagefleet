import { auth } from './auth'
import { isAdminEmail } from './flags'

/** An Error the API answers with `status`; anything else is a 500. */
export function httpError(status: number, message: string) {
	return Object.assign(new Error(message), { status })
}

/** The better-auth session the request's cookie carries, or null. */
export function getSession(request: Request) {
	return auth.api.getSession({ headers: request.headers })
}

/** 401 without a session: the web client sends the visitor to /login. */
export async function requireUser(request: Request) {
	const session = await getSession(request)
	if (!session) {
		throw httpError(401, 'Sign in first')
	}
	return session.user
}

/** Guard for the admin API. The route guard in the web client only hides the
 *  page; this is what protects the reads and mutations behind it. */
export async function requireAdmin(request: Request) {
	const user = await requireUser(request)
	if (!isAdminEmail(user.email)) {
		throw httpError(403, 'Admins only')
	}
	return user
}
