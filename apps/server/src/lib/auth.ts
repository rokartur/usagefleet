import { isIP } from 'node:net'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api'
import { username } from 'better-auth/plugins'
import { eq } from 'drizzle-orm'
import { db } from '../db'
import * as schema from '../db/schema'
import { isAdminEmail, signupEnabled } from './flags'
import { proxyTrusted } from './rate-limit'

// better-auth only WARNS on a short secret; enforce it. The secret signs/encrypts
// session data, so a weak one silently weakens session integrity. Vite only
// bundles this module at build time (it never executes it, unlike `next build`),
// so the check can run unconditionally in production.
const secret = process.env.BETTER_AUTH_SECRET
if (process.env.NODE_ENV === 'production' && (!secret || secret.length < 32)) {
	throw new Error('BETTER_AUTH_SECRET must be set to at least 32 characters in production')
}

// Reverse-proxy addresses (IPs or CIDR ranges) better-auth may strip off
// X-Forwarded-For to reach the real client. It cannot read TRUST_PROXY, which is
// a hop count rather than the address list better-auth matches on, so this is a
// second knob for the same promise: the app port is reachable only through the
// proxy named here.
//
// Entries are validated here because better-auth drops malformed ones with only
// a log line. Counting the raw strings would let a typo read as "configured"
// while the effective list is empty — exactly the state the warning below exists
// to catch.
const trustedProxies = (process.env.TRUSTED_PROXIES ?? '')
	.split(',')
	.map(entry => entry.trim())
	.filter(entry => {
		// Mirrors better-auth's own parseCIDR: split on the LAST slash, digits only
		// in the prefix. A looser check here would accept "10.0.0.0/" or "/0x8",
		// which it drops — and a list that parses here but not there is exactly the
		// silent half-configuration this filter exists to prevent.
		const slash = entry.lastIndexOf('/')
		const version = isIP(slash === -1 ? entry : entry.slice(0, slash))
		if (!version) {
			return false
		}
		if (slash === -1) {
			return true
		}
		const prefix = entry.slice(slash + 1)
		return /^\d+$/.test(prefix) && Number(prefix) <= (version === 4 ? 32 : 128)
	})

// Both pre-auth throttles need to know which requests genuinely came through the
// proxy before they can bucket by caller: TRUST_PROXY gates the collector
// endpoints (rate-limit.ts), TRUSTED_PROXIES gates better-auth's. Unset is a
// working deployment with no per-caller limit, not a broken one, so it warns
// rather than throws.
if (process.env.NODE_ENV === 'production' && !(proxyTrusted() && trustedProxies.length > 0)) {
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
	advanced: { ipAddress: { trustedProxies } },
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
	onAPIError: { errorURL: '/login' },
	user: {
		deleteUser: {
			enabled: true,
			// In the hook rather than the settings UI because /delete-user is
			// reachable directly with any valid session.
			beforeDelete: async user => assertDeletable(user),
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
