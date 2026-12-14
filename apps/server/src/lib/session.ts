import { auth, viewedAccount } from './auth'
import { isAdminEmail } from './flags'

/** An Error the API answers with `status`; anything else is a 500. */
export function httpError(status: number, message: string) {
	return Object.assign(new Error(message), { status })
}

/** The better-auth session the request's cookie carries, or null. */
export function getSession(request: Request) {
	return auth.api.getSession({ headers: request.headers })
}

/** The user whose data the request reads: the signed-in one, or for a viewer the account
 *  an admin pointed it at, which it may only GET. 401 without a session. */
export async function requireUser(request: Request) {
	const signedIn = await signedInUser(request)
	const owner = await viewedAccount(signedIn.id)
	if (!owner) {
		return { ...signedIn, viewer: false }
	}
	if (request.method !== 'GET') {
		throw httpError(403, 'Read-only account')
	}
	return { ...signedIn, ...owner, viewer: true }
}

/** Guard for the admin API. The route guard in the web client only hides the
 *  page; this is what protects the reads and mutations behind it. */
export async function requireAdmin(request: Request) {
	// Not requireUser: a viewer of an admin would pass with the admin's address.
	const user = await signedInUser(request)
	if (!isAdminEmail(user.email)) {
		throw httpError(403, 'Admins only')
	}
	return user
}

/** 401 without a session: the web client sends the visitor to /login. */
async function signedInUser(request: Request) {
	const session = await getSession(request)
	if (!session) {
		throw httpError(401, 'Sign in first')
	}
	return session.user
}
