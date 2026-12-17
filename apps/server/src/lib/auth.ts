import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api'
import { username } from 'better-auth/plugins'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db'
import * as schema from '../db/schema'
import { isAdminEmail, signupEnabled } from './flags'
import { proxyTrusted, trustedProxies } from './rate-limit'

// better-auth only WARNS on a short secret; enforce it. The secret signs/encrypts
// session data, so a weak one silently weakens session integrity. Vite only
// bundles this module at build time (it never executes it, unlike `next build`),
// so the check can run unconditionally in production.
const secret = process.env.BETTER_AUTH_SECRET
if (process.env.NODE_ENV === 'production' && (!secret || secret.length < 32)) {
	throw new Error('BETTER_AUTH_SECRET must be set to at least 32 characters in production')
}

const proxies = trustedProxies()

// Both pre-auth throttles need to know which requests genuinely came through the
// proxy before they can bucket by caller: TRUST_PROXY gates the collector
// endpoints (rate-limit.ts), TRUSTED_PROXIES gates better-auth's. Unset is a
// working deployment with no per-caller limit, not a broken one, so it warns
// rather than throws.
if (process.env.NODE_ENV === 'production' && !(proxyTrusted() && proxies.length > 0)) {
	console.warn(
		'[usagefleet] TRUST_PROXY / TRUSTED_PROXIES are not both set: pre-auth rate limits fall back to a shared bucket and cannot throttle one abusive caller.',
	)
}

/** Refuses to delete an account that would lock out the admin panel.
 *  Shared by self-service deletion and the admin panel's. */
export function assertDeletable(user: { email: string }) {
	// An admin is defined by ADMIN_EMAILS, so deleting the account leaves the
	// panel pointing at a user that no longer exists, and an admin address cannot
	// sign up again. Remove the address from ADMIN_EMAILS first, which is a
	// deliberate act rather than one click.
	if (isAdminEmail(user.email)) {
		throw new APIError('BAD_REQUEST', {
			message: 'Remove this address from ADMIN_EMAILS before deleting the account.',
		})
	}
}

/**
 * Deletes the viewer accounts of an account about to be deleted. A viewer is a shared login that
 * exists to read that one account and is refused every write; left behind without it, it would be
 * an ordinary read-write account in the hands of everyone who shares it. `viewer_of` refuses the
 * owner's deletion (ON DELETE RESTRICT) on any path that skips this.
 */
export async function deleteViewersOf(userId: string) {
	const viewers = db
		.select({ id: schema.userSettings.userId })
		.from(schema.userSettings)
		.where(eq(schema.userSettings.viewerOf, userId))
	await db.delete(schema.user).where(inArray(schema.user.id, viewers))
}

/** The account a viewer reads in place of its own, undefined for any other user. */
export async function viewedAccount(userId: string) {
	const owners = await db
		.select({ email: schema.user.email, id: schema.user.id })
		.from(schema.userSettings)
		.innerJoin(schema.user, eq(schema.user.id, schema.userSettings.viewerOf))
		.where(eq(schema.userSettings.userId, userId))
	return owners.at(0)
}

// A viewer is one login many people share, so none of them may change or end it for the rest.
const VIEWER_REFUSED = new Set([
	// Every session of the shared login, with the other holders' addresses and session tokens.
	'/list-sessions',
	'/change-password',
	'/update-user',
	'/delete-user',
	'/revoke-session',
	'/revoke-sessions',
	'/revoke-other-sessions',
])

export const auth = betterAuth({
	secret,
	database: drizzleAdapter(db, {
		provider: 'pg',
		schema,
	}),
	// Without this better-auth cannot name the caller behind a multi-hop
	// X-Forwarded-For: it buckets every request under one "no-trusted-ip" key, and
	// its own pre-auth defaults (3 sign-ins per 10s) then throttle the whole
	// deployment instead of one attacker. A single-hop header resolves per-caller
	// without this list, which is why the tight defaults are left alone — widening
	// them from config would weaken brute-force protection on the common
	// single-proxy deployment to paper over a misconfiguration the warning above
	// already reports.
	advanced: { ipAddress: { trustedProxies: proxies } },
	// One way in: email (or username) + password. No mail is ever sent, so an
	// address is never confirmed and a forgotten password is set again by an admin
	// on /admin (lib/accounts.ts), not by a mailed link.
	// disableSignUp rejects unknown users server-side (real enforcement, not just UI).
	emailAndPassword: {
		enabled: true,
		disableSignUp: !signupEnabled(),
	},

	// ADMIN_EMAILS alone opens /admin and a sign-up proves no address, so an admin
	// address never signs up: its account comes from ADMIN_PASSWORD or another admin.
	hooks: {
		before: createAuthMiddleware(async ctx => {
			// Before the username plugin's own hook, which answers that a name is taken even with sign-up off.
			if (ctx.path === '/sign-up/email' && !signupEnabled()) {
				throw new APIError('FORBIDDEN', { message: 'Sign-up is closed.' })
			}
			if (ctx.path === '/sign-up/email' && typeof ctx.body?.email === 'string' && isAdminEmail(ctx.body.email)) {
				throw new APIError('FORBIDDEN', { message: 'This address cannot sign up here.' })
			}
			if (VIEWER_REFUSED.has(ctx.path)) {
				const session = await getSessionFromCtx(ctx)
				if (session && (await viewedAccount(session.user.id))) {
					throw new APIError('FORBIDDEN', { message: 'Read-only account' })
				}
			}
		}),
	},

	// Last resort for failures that arrive with no callback URL to return to (a
	// hand-typed endpoint). Without it better-auth serves its own bare
	// /api/auth/error page; /login at least reads ?error=.
	// The sign-up form checks nothing ahead of submitting, and open to all this answers which usernames exist.
	disabledPaths: ['/is-username-available'],
	onAPIError: { errorURL: '/login' },
	user: {
		deleteUser: {
			enabled: true,
			// In the hook rather than the settings UI because /delete-user is
			// reachable directly with any valid session.
			beforeDelete: async user => {
				assertDeletable(user)
				await deleteViewersOf(user.id)
			},
		},
	},
	plugins: [
		// Adds /sign-in/username next to /sign-in/email. The default validator only
		// accepts [a-zA-Z0-9_.], so a username can never contain '@' — which is what
		// lets the login form pick an endpoint by looking for one, with no ambiguous
		// case in between. Usernames are stored lowercased and unique;
		// displayUsername keeps the typed casing.
		username(),
	],
})

export type Auth = typeof auth
