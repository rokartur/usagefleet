import { type } from 'arktype'
import { eq } from 'drizzle-orm'
import { db } from '../db'
import { devices, pushSubscriptions } from '../db/schema'
import { auth } from './auth'
import { adminEmails } from './flags'

const Email = type('string.email <= 254')

async function hashPassword(password: string) {
	const { config, hash } = (await auth.$context).password
	if (password.length < config.minPasswordLength || password.length > config.maxPasswordLength) {
		throw new Error(`A password is ${config.minPasswordLength} to ${config.maxPasswordLength} characters.`)
	}
	return hash(password)
}

/** A new account as an admin (or ADMIN_PASSWORD) makes it: no sign-up form, no confirmation. */
export async function createAccount(rawEmail: string, password: string) {
	const email = Email.assert(rawEmail.trim().toLowerCase())
	const hash = await hashPassword(password)
	const { internalAdapter } = await auth.$context
	if (await internalAdapter.findUserByEmail(email)) {
		throw new Error('An account with this email already exists.')
	}
	const user = await internalAdapter.createUser(
		{ email, emailVerified: false, name: email.split('@')[0] },
		{ method: 'email-password' },
	)
	await internalAdapter.linkAccount({ accountId: user.id, password: hash, providerId: 'credential', userId: user.id })
}

/** Sets the password an account signs in with and signs it out everywhere: the stand-in
 *  for a mailed reset link. An account left over from the removed GitHub/Google sign-in
 *  has no credential row yet and gets one. */
export async function setPassword(userId: string, password: string) {
	const hash = await hashPassword(password)
	const { internalAdapter } = await auth.$context
	const accounts = await internalAdapter.findAccounts(userId)
	if (accounts.some(account => account.providerId === 'credential')) {
		await internalAdapter.updatePassword(userId, hash)
	} else {
		await internalAdapter.linkAccount({ accountId: userId, password: hash, providerId: 'credential', userId })
		// A row with no password is one nobody could sign in to, so this hands it to whoever holds the
		// new password. The device tokens made under its earlier holder would go on writing usage to
		// it and asking its pool, and its browsers would go on getting the reset pushes: both end with
		// the sessions.
		await db.update(devices).set({ revoked: true }).where(eq(devices.userId, userId))
		await db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, userId))
	}
	await internalAdapter.deleteUserSessions(userId)
}

/** Gives every ADMIN_EMAILS address a way in with ADMIN_PASSWORD: a missing account is
 *  created, one without a password gets it. A password already set is left alone, so
 *  one changed on /account survives a restart. */
export async function seedAdmins() {
	const password = process.env.ADMIN_PASSWORD
	if (!password) {
		return
	}
	const { internalAdapter } = await auth.$context
	for (const email of adminEmails()) {
		const found = await internalAdapter.findUserByEmail(email, { includeAccounts: true })
		if (!found) {
			await createAccount(email, password)
		} else if (!found.accounts.some(account => account.providerId === 'credential')) {
			await setPassword(found.user.id, password)
		}
	}
}
