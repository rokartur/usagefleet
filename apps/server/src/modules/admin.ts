import { desc, eq, sql } from 'drizzle-orm'
import { db } from '../db'
import { devices, user, userSettings } from '../db/schema'
import { createAccount, setPassword } from '../lib/accounts'
import { assertDeletable, deleteViewersOf } from '../lib/auth'
import { ensureSettings, getDashboardOverview } from '../lib/data'
import { parseDeviceLimit } from '../lib/device-limit'
import { isAdminEmail } from '../lib/flags'
import { httpError } from '../lib/session'
import { adminModule } from '../lib/web-module'

/** Newest accounts first, capped: this is an operator list, not a CRM. */
const LIST_LIMIT = 200

const FORM = { parse: 'none' } as const

export const adminWebRoutes = adminModule('/api/web/admin')
	.get('/users', () => listAccounts())
	// One user's dashboard exactly as they see it — same query path as /dashboard,
	// so an operator debugging "my numbers look wrong" reads the same numbers.
	.get('/users/:userId', async ({ params: { userId } }) => {
		const [target] = await db.select({ email: user.email }).from(user).where(eq(user.id, userId)).limit(1)
		if (!target) {
			throw httpError(404, 'User not found')
		}
		return { id: userId, email: target.email, ...(await getDashboardOverview(userId)) }
	})
	// Cap (or uncap) how many active devices one account may hold. Empty input clears the limit.
	.post('/device-limit', FORM, async ({ request }) => {
		const formData = await request.formData()
		const userId = String(formData.get('userId'))
		const limit = parseDeviceLimit(String(formData.get('deviceLimit') ?? ''))
		await ensureSettings(userId)
		await db.update(userSettings).set({ deviceLimit: limit }).where(eq(userSettings.userId, userId))
	})
	// A new account, made by an admin: the only way in unless ALLOW_SIGNUP=true.
	.post('/users/create', FORM, async ({ request }) => {
		const formData = await request.formData()
		await createAccount(String(formData.get('email')), String(formData.get('password')))
	})
	// A new password for one account, since no reset link is ever mailed.
	.post('/users/password', FORM, async ({ request }) => {
		const formData = await request.formData()
		await setPassword(String(formData.get('userId')), String(formData.get('password')))
	})
	// Pin the prompt guard on for one account; see `userSettings.enforcedBlocking`.
	.post('/enforced-blocking', FORM, async ({ request }) => {
		const formData = await request.formData()
		const userId = String(formData.get('userId'))
		await ensureSettings(userId)
		await db
			.update(userSettings)
			.set({ enforcedBlocking: formData.get('enforcedBlocking') === 'on' })
			.where(eq(userSettings.userId, userId))
	})
	// Let one account serve its Claude accounts as a pool; see `userSettings.poolEnabled`.
	.post('/pool-enabled', FORM, async ({ request }) => {
		const formData = await request.formData()
		const userId = String(formData.get('userId'))
		await ensureSettings(userId)
		await db
			.update(userSettings)
			.set({ poolEnabled: formData.get('poolEnabled') === 'on' })
			.where(eq(userSettings.userId, userId))
	})
	// Make one account a viewer of the admin who flips the switch; see `userSettings.viewerOf`.
	.post('/viewer', FORM, async ({ admin, request }) => {
		const formData = await request.formData()
		const userId = String(formData.get('userId'))
		if (userId === admin.id) {
			throw httpError(400, 'An account cannot be a viewer of itself')
		}
		await ensureSettings(userId)
		await db
			.update(userSettings)
			.set({ viewerOf: formData.get('viewer') === 'on' ? admin.id : null })
			.where(eq(userSettings.userId, userId))
	})
	.post('/users/delete', FORM, async ({ request }) => {
		const formData = await request.formData()
		const [target] = await db
			.select({ email: user.email, id: user.id })
			.from(user)
			.where(eq(user.id, String(formData.get('userId'))))
		if (!target) {
			throw httpError(404, 'User not found')
		}
		assertDeletable(target)
		await deleteViewersOf(target.id)
		// Sessions, devices, groups and usage all cascade from the user row.
		await db.delete(user).where(eq(user.id, target.id))
	})

/** Every account with the two numbers an operator actually needs: what it may
 *  hold and what it uses. Two flat queries joined in memory rather than one per user. */
async function listAccounts() {
	const [accounts, deviceCounts] = await Promise.all([
		db
			.select({
				createdAt: user.createdAt,
				deviceLimit: userSettings.deviceLimit,
				email: user.email,
				enforcedBlocking: userSettings.enforcedBlocking,
				id: user.id,
				poolEnabled: userSettings.poolEnabled,
				username: user.displayUsername,
				viewerOf: userSettings.viewerOf,
			})
			.from(user)
			.leftJoin(userSettings, eq(userSettings.userId, user.id))
			.orderBy(desc(user.createdAt))
			.limit(LIST_LIMIT),
		db
			.select({ n: sql<number>`count(*)::int`, userId: devices.userId })
			.from(devices)
			.where(eq(devices.revoked, false))
			.groupBy(devices.userId),
	])

	const active = new Map(deviceCounts.map(row => [row.userId, row.n]))
	return accounts.map(a => ({
		...a,
		activeDevices: active.get(a.id) ?? 0,
		// Mirrors assertDeletable() so the button only shows where it can work.
		deletable: !isAdminEmail(a.email),
		// Null when the account never saved a settings row.
		enforcedBlocking: a.enforcedBlocking ?? false,
		poolEnabled: a.poolEnabled ?? false,
		viewer: a.viewerOf !== null,
	}))
}
