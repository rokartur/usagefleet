import { and, eq, lt, sql } from 'drizzle-orm'
import { db } from '../db'
import { devices, userSettings } from '../db/schema'

/** The ceiling of the admin panel's limit field: a slipped keystroke cannot store 8000. */
const MAX_DEVICE_LIMIT = 1000

/** Reads the admin panel's limit field. Blank or unparseable is null: no limit. */
export const parseDeviceLimit = (raw: string): number | null => {
	const limit = Math.trunc(Number(raw))
	return raw.trim() === '' || !Number.isFinite(limit) ? null : Math.min(Math.max(limit, 0), MAX_DEVICE_LIMIT)
}

/** Whether the device with `older` active devices created before it fits a limit. Null is no limit. */
export const fitsLimit = (older: number, limit: number | null): boolean => limit === null || older < limit

/** Active devices the account may hold: what an admin set on /admin, or null for no limit. */
export async function deviceLimit(userId: string): Promise<number | null> {
	const [settings] = await db
		.select({ deviceLimit: userSettings.deviceLimit })
		.from(userSettings)
		.where(eq(userSettings.userId, userId))
		.limit(1)
	return settings?.deviceLimit ?? null
}

/** Creating a device is capped, but an admin can lower the limit under what an account
 *  already holds, so the collector APIs re-check on every call. Slots go to the oldest
 *  active devices; the rest are parked, not revoked, and return once the limit fits. */
export async function deviceWithinLimit(device: { userId: string; createdAt: Date }): Promise<boolean> {
	const limit = await deviceLimit(device.userId)
	if (limit === null) {
		return true
	}
	const [older] = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(devices)
		.where(
			and(eq(devices.userId, device.userId), eq(devices.revoked, false), lt(devices.createdAt, device.createdAt)),
		)
	return fitsLimit(older?.n ?? 0, limit)
}

/** The 402 the collector sees once its device falls outside the limit. Touches
 *  lastSeenAt on the way out: a parked device still calls in every cycle, and
 *  without this the Devices page shows it as last seen the moment it was
 *  parked, i.e. dead, while it is running right now. */
export async function overDeviceLimit(deviceId: string) {
	await db.update(devices).set({ lastSeenAt: new Date() }).where(eq(devices.id, deviceId))
	// The status and `code` are what collectors already in the field read.
	return Response.json({ code: 'plan_limit', error: "device is outside the account's device limit" }, { status: 402 })
}
