import { randomUUID } from 'node:crypto'
import { createServerFn } from '@tanstack/react-start'
import { type } from 'arktype'
import { and, asc, eq, ne, sql } from 'drizzle-orm'
import { createTranslator } from 'use-intl'
import { db } from '@/db'
import { anthropicAdminKeys, claudeAccounts, devices, groups, projectMerges, pushSubscriptions } from '@/db/schema'
import { ADMIN_KEY_PREFIX, checkAdminKey, sealAdminKey } from '@/lib/anthropic-admin'
import { connectClaudeAccount, startClaudeLogin } from '@/lib/claude-oauth'
import { ensureDefaultGroup, ensureSettings } from '@/lib/data'
import { deviceLimit } from '@/lib/device-limit'
import { generateDeviceToken } from '@/lib/device-token'
import { detectLocale } from '@/lib/i18n'
import { isNotifyMode } from '@/lib/notify-modes'
import { isPushEndpoint } from '@/lib/reset-push'
import { requireUser } from '@/lib/session'
import { MESSAGES } from '@/messages'

/** Accept only a #rrggbb hex color; fall back to the default otherwise so a
 *  malformed value can't render a broken swatch or pollute stored data. */
function safeColor(v: string): string {
	return /^#[0-9a-fA-F]{6}$/.test(v) ? v : '#6366f1'
}

/** A group's slice weight from the form; the dialog's number input enforces the same range. */
function sliceWeight(value: unknown): number {
	const weight = Number(value)
	if (!Number.isInteger(weight) || weight < 1 || weight > 100) {
		throw new Error('Slice weight must be a whole number from 1 to 100')
	}
	return weight
}

/** Longest device or group name we store. Both columns are `text`, so nothing
 *  underneath bounds them, and every name is echoed into each dashboard poll —
 *  one oversized name would be re-sent to every tab every 5 seconds. */
const MAX_NAME = 64

/** A trimmed, length-capped name, or null when there is no usable one. Takes
 *  `unknown` because all of these arrive from the client: `createDevice` is
 *  handed parsed JSON, and `FormData.get` returns a `File` just as readily as a
 *  string. */
function safeName(value: unknown): string | null {
	const trimmed = typeof value === 'string' ? value.trim() : ''
	return trimmed ? trimmed.slice(0, MAX_NAME) : null
}

/** Payload for {@link createDevice} — the one server fn here taking JSON rather
 *  than FormData. Without a real check its handler trusted the shape outright,
 *  so a posted `name: 123` reached `.trim()` and answered 500.
 *
 *  Both ceilings are rejection limits, not storage limits, and they sit far above
 *  any real name so only abuse meets them. They bound what reaches the database
 *  and `ownedGroupId`, not what the server reads off the wire — this runs after
 *  the body has been received and parsed. Capping the transport would take a
 *  `readJsonCapped` equivalent, which `createServerFn` has no hook for. */
const deviceInput = type({ groupId: 'string <= 64 | null', name: 'string <= 256' })

/** Payload for {@link mergeProjects}. Paths are cwds the dashboard echoes back,
 *  so they share ingest's 512 ceiling; the count caps one oversized insert. */
const mergeInput = type({ name: 'string <= 256', paths: '(string <= 512)[] <= 1000' })

/** Count the user's groups (for the per-account cap). */
async function groupCount(userId: string): Promise<number> {
	const rows = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(groups)
		.where(eq(groups.ownerId, userId))
	return rows[0]?.n ?? 0
}

export const createGroup = createServerFn({ method: 'POST' })
	.inputValidator((formData: FormData) => formData)
	.handler(async ({ data: formData }) => {
		const user = await requireUser()
		const name = safeName(formData.get('name'))
		const color = safeColor(String(formData.get('color') ?? '#6366f1'))
		if (!name) {
			return
		}
		// One group per device slot of a limited account. Silently ignore over-cap
		// creates; the UI also disables the form.
		const maxGroups = await deviceLimit(user.id)
		if (maxGroups !== null && (await groupCount(user.id)) >= maxGroups) {
			return
		}
		await db.insert(groups).values({
			blockOnSessionLimit: formData.has('blockOnSessionLimit'),
			blockOnWeeklyLimit: formData.has('blockOnWeeklyLimit'),
			color,
			id: randomUUID(),
			name,
			ownerId: user.id,
			sliceWeight: sliceWeight(formData.get('sliceWeight')),
			// Enforced blocking exempts watch-only groups, so a new one would dodge it.
			watchOnly: formData.has('watchOnly') && !(await ensureSettings(user.id)).enforcedBlocking,
		})
	})

/** Edit a group's color, name, slice weight, its two blocking switches and watch-only. */
export const updateGroup = createServerFn({ method: 'POST' })
	.inputValidator((formData: FormData) => formData)
	.handler(async ({ data: formData }) => {
		const user = await requireUser()
		const id = String(formData.get('id'))
		const color = safeColor(String(formData.get('color') ?? '#6366f1'))
		const { enforcedBlocking } = await ensureSettings(user.id)
		// Unchecked boxes aren't submitted, so absence is the "off" signal. Under enforced
		// blocking the dialog locks and posts none of them: the stored ones wait for the lift.
		const set: {
			blockOnSessionLimit?: boolean
			blockOnWeeklyLimit?: boolean
			color: string
			name?: string
			sliceWeight?: number
			watchOnly?: boolean
		} = enforcedBlocking
			? { color }
			: {
					blockOnSessionLimit: formData.has('blockOnSessionLimit'),
					blockOnWeeklyLimit: formData.has('blockOnWeeklyLimit'),
					color,
					sliceWeight: sliceWeight(formData.get('sliceWeight')),
					watchOnly: formData.has('watchOnly'),
				}
		// An absent field and a blank one mean the same thing here: leave the stored
		// name alone.
		const name = safeName(formData.get('name'))
		if (name) {
			set.name = name
		}
		await db
			.update(groups)
			.set(set)
			.where(and(eq(groups.id, id), eq(groups.ownerId, user.id)))
	})

export const deleteGroup = createServerFn({ method: 'POST' })
	.inputValidator((formData: FormData) => formData)
	.handler(async ({ data: formData }) => {
		const user = await requireUser()
		const id = String(formData.get('id'))
		// Reassign this group's devices before deleting so none are left ungrouped.
		const other = await db
			.select({ id: groups.id })
			.from(groups)
			.where(and(eq(groups.ownerId, user.id), ne(groups.id, id)))
			// A watch-only target would let enforced blocking's devices dodge the guard.
			.orderBy(asc(groups.watchOnly), asc(groups.createdAt))
			.limit(1)
		const hasDevices = (
			await db
				.select({ id: devices.id })
				.from(devices)
				.where(and(eq(devices.userId, user.id), eq(devices.groupId, id)))
				.limit(1)
		)[0]
		if (hasDevices) {
			// Target an existing other group, or mint a fresh Default if this was the last.
			let targetId = other[0]?.id
			if (!targetId) {
				const made = await db
					.insert(groups)
					.values({
						color: '#6366f1',
						id: randomUUID(),
						name: 'Default',
						ownerId: user.id,
					})
					.returning()
				targetId = made[0].id
			}
			await db
				.update(devices)
				.set({ groupId: targetId })
				.where(and(eq(devices.userId, user.id), eq(devices.groupId, id)))
		}
		await db.delete(groups).where(and(eq(groups.id, id), eq(groups.ownerId, user.id)))
	})

/** Returns groupId only if it belongs to the user; null otherwise. Prevents
 *  attaching a device to another tenant's group (IDOR), and under enforced
 *  blocking to a watch-only group, which sits outside the guard and the split. */
async function ownedGroupId(userId: string, groupId: string | null): Promise<string | null> {
	if (!groupId) {
		return null
	}
	const [owned] = await db
		.select({ watchOnly: groups.watchOnly })
		.from(groups)
		.where(and(eq(groups.id, groupId), eq(groups.ownerId, userId)))
		.limit(1)
	if (!owned) {
		return null
	}
	if (owned.watchOnly && (await ensureSettings(userId)).enforcedBlocking) {
		return null
	}
	return groupId
}

export const assignDeviceGroup = createServerFn({ method: 'POST' })
	.inputValidator((formData: FormData) => formData)
	.handler(async ({ data: formData }) => {
		const user = await requireUser()
		const deviceId = String(formData.get('deviceId'))
		const raw = String(formData.get('groupId') ?? '')
		// Every device must belong to a group — fall back to the default rather than null.
		const owned = await ownedGroupId(user.id, raw === '' ? null : raw)
		const groupId = owned ?? (await ensureDefaultGroup(user.id)).id
		await db
			.update(devices)
			.set({ groupId })
			.where(and(eq(devices.id, deviceId), eq(devices.userId, user.id)))
	})

/** Per-device kill switch for `usagefleet guard`: off = that machine is never
 *  refused a prompt, even when its group's blocking switches are on. */
export const setDeviceBlocking = createServerFn({ method: 'POST' })
	.inputValidator((formData: FormData) => formData)
	.handler(async ({ data: formData }) => {
		const user = await requireUser()
		const deviceId = String(formData.get('deviceId'))
		// Unchecked switches aren't submitted, so absence means "off".
		await db
			.update(devices)
			.set({ blockingEnabled: formData.get('enabled') === 'on' })
			.where(and(eq(devices.id, deviceId), eq(devices.userId, user.id)))
	})

/** Per-device desktop alert preset. The collector picks it up from its next limits
 *  read; a mode pinned in the machine's own config still wins. */
export const setDeviceNotifyMode = createServerFn({ method: 'POST' })
	.inputValidator((formData: FormData) => formData)
	.handler(async ({ data: formData }) => {
		const user = await requireUser()
		const notifyMode = formData.get('notifyMode')
		if (!isNotifyMode(notifyMode)) {
			throw new TypeError('Unknown alert mode')
		}
		await db
			.update(devices)
			.set({ notifyMode })
			.where(and(eq(devices.id, String(formData.get('deviceId'))), eq(devices.userId, user.id)))
	})

/** Creates a device + its API token. Returns the plaintext token ONCE. */
export const createDevice = createServerFn({ method: 'POST' })
	.inputValidator((data: unknown) => {
		const parsed = deviceInput(data)
		if (parsed instanceof type.errors) {
			throw new TypeError(parsed.summary)
		}
		return parsed
	})
	.handler(async ({ data: { name, groupId } }): Promise<{ id: string; token: string }> => {
		const user = await requireUser()
		// Revoked devices don't hold a slot — otherwise you'd have to hard-delete
		// audit history to add a machine. The UI also disables the form at the cap.
		const [{ n: active } = { n: 0 }] = await db
			.select({ n: sql<number>`count(*)::int` })
			.from(devices)
			.where(and(eq(devices.userId, user.id), eq(devices.revoked, false)))
		const maxDevices = await deviceLimit(user.id)
		if (maxDevices !== null && active >= maxDevices) {
			// Thrown server-side but rendered by the client as-is, so it has to be
			// translated here rather than at the call site.
			const locale = detectLocale()
			const t = createTranslator({ locale, messages: MESSAGES[locale], namespace: 'dash.limits' })
			throw new Error(t('deviceLimitReached', { limit: maxDevices }))
		}
		// Devices are always grouped — fall back to the default when none is chosen.
		const safeGroupId = (await ownedGroupId(user.id, groupId || null)) ?? (await ensureDefaultGroup(user.id)).id
		const { token, tokenHash, tokenPrefix } = generateDeviceToken()
		const id = randomUUID()
		await db.insert(devices).values({
			groupId: safeGroupId,
			id,
			name: safeName(name) ?? 'New device',
			tokenHash,
			tokenPrefix,
			userId: user.id,
		})
		return { id, token }
	})

/** One-way: a device is either active or revoked, never removed.
 *
 *  Deleting it would take the usage history it reported with it, and a token
 *  that once existed should stay auditable. Revoked rows don't count toward
 *  the device limit, so keeping them costs the user nothing. */
export const revokeDevice = createServerFn({ method: 'POST' })
	.inputValidator((formData: FormData) => formData)
	.handler(async ({ data: formData }) => {
		const user = await requireUser()
		const id = String(formData.get('id'))
		await db
			.update(devices)
			.set({ revoked: true })
			.where(and(eq(devices.id, id), eq(devices.userId, user.id)))
	})

/** Drops an account with no live device off the dashboard; a device signing back in shows it again. */
export const hideClaudeAccount = createServerFn({ method: 'POST' })
	.inputValidator((formData: FormData) => formData)
	.handler(async ({ data: formData }) => {
		const user = await requireUser()
		const id = String(formData.get('id'))
		await db
			.update(claudeAccounts)
			.set({ hiddenAt: new Date() })
			.where(and(eq(claudeAccounts.id, id), eq(claudeAccounts.userId, user.id)))
	})

/** Fold project paths into one hand-named project. A path already merged
 *  elsewhere moves here, so re-merging a merged row renames or extends it. */
export const mergeProjects = createServerFn({ method: 'POST' })
	.inputValidator((formData: FormData) => {
		const parsed = mergeInput({ name: formData.get('name'), paths: formData.getAll('path') })
		if (parsed instanceof type.errors) {
			throw new TypeError(parsed.summary)
		}
		return parsed
	})
	.handler(async ({ data }) => {
		const user = await requireUser()
		const name = safeName(data.name)
		const paths = [...new Set(data.paths)]
		if (!name || paths.length === 0) {
			return
		}
		await db
			.insert(projectMerges)
			.values(paths.map(path => ({ name, path, userId: user.id })))
			.onConflictDoUpdate({ set: { name }, target: [projectMerges.userId, projectMerges.path] })
	})

/** Split a hand-made project back into its paths. */
export const unmergeProject = createServerFn({ method: 'POST' })
	.inputValidator((formData: FormData) => formData)
	.handler(async ({ data: formData }) => {
		const user = await requireUser()
		const name = String(formData.get('name'))
		await db.delete(projectMerges).where(and(eq(projectMerges.userId, user.id), eq(projectMerges.name, name)))
	})

/** A browser's PushSubscription.toJSON(). p256dh is a 65-byte key and auth 16 bytes, both base64url. */
const pushInput = type({
	endpoint: 'string <= 1024',
	keys: { auth: '/^[A-Za-z0-9_-]{1,64}$/', p256dh: '/^[A-Za-z0-9_-]{1,128}$/' },
})

/** Browsers per user that may hold a reset push; each one is a POST per reset. */
const MAX_PUSH_SUBSCRIPTIONS = 20

/** Turn on reset pushes for the calling browser. */
export const savePushSubscription = createServerFn({ method: 'POST' })
	.inputValidator((data: unknown) => {
		const parsed = pushInput(data)
		if (parsed instanceof type.errors) {
			throw new TypeError(parsed.summary)
		}
		if (!isPushEndpoint(parsed.endpoint)) {
			throw new TypeError('Not a known push service endpoint')
		}
		return parsed
	})
	.handler(async ({ data: { endpoint, keys } }) => {
		const user = await requireUser()
		const [{ n } = { n: 0 }] = await db
			.select({ n: sql<number>`count(*)::int` })
			.from(pushSubscriptions)
			.where(and(eq(pushSubscriptions.userId, user.id), ne(pushSubscriptions.endpoint, endpoint)))
		if (n >= MAX_PUSH_SUBSCRIPTIONS) {
			throw new Error(`At most ${MAX_PUSH_SUBSCRIPTIONS} browsers can get reset notifications`)
		}
		const row = { auth: keys.auth, locale: detectLocale(), p256dh: keys.p256dh, userId: user.id }
		await db
			.insert(pushSubscriptions)
			.values({ endpoint, ...row })
			.onConflictDoUpdate({ set: row, target: pushSubscriptions.endpoint })
	})

/** Turn reset pushes off for the calling browser. */
export const deletePushSubscription = createServerFn({ method: 'POST' })
	.inputValidator((data: unknown) => {
		const parsed = type({ endpoint: 'string <= 1024' })(data)
		if (parsed instanceof type.errors) {
			throw new TypeError(parsed.summary)
		}
		return parsed
	})
	.handler(async ({ data: { endpoint } }) => {
		const user = await requireUser()
		await db
			.delete(pushSubscriptions)
			.where(and(eq(pushSubscriptions.userId, user.id), eq(pushSubscriptions.endpoint, endpoint)))
	})

/** Connect an Anthropic Console Admin API key. It is tried against Anthropic first, so a wrong key is never stored. */
export const saveAdminKey = createServerFn({ method: 'POST' })
	.inputValidator((formData: FormData) => formData)
	.handler(async ({ data: formData }) => {
		const user = await requireUser()
		const adminKey = String(formData.get('adminKey') ?? '').trim()
		if (!adminKey.startsWith(ADMIN_KEY_PREFIX) || adminKey.length > 256) {
			throw new Error('Not an Anthropic Admin API key')
		}
		await checkAdminKey(adminKey)
		const row = { ciphertext: await sealAdminKey(adminKey), hint: adminKey.slice(-4) }
		await db
			.insert(anthropicAdminKeys)
			.values({ ...row, userId: user.id })
			.onConflictDoUpdate({ set: row, target: anthropicAdminKeys.userId })
	})

export const removeAdminKey = createServerFn({ method: 'POST' })
	.inputValidator((formData: FormData) => formData)
	.handler(async () => {
		const user = await requireUser()
		await db.delete(anthropicAdminKeys).where(eq(anthropicAdminKeys.userId, user.id))
	})

/** The signed-in user, once an admin switched the account pool on for them. */
async function requirePoolUser() {
	const user = await requireUser()
	const settings = await ensureSettings(user.id)
	if (!settings.poolEnabled) {
		throw new Error('The account pool is not enabled for this account')
	}
	return user
}

/** Starts a Claude sign-in for the pool. The browser holds the verifier until the code is pasted back. */
export const startPoolLogin = createServerFn({ method: 'POST' }).handler(async () => {
	await requirePoolUser()
	return startClaudeLogin()
})

/** Trades the `code#state` Anthropic showed for tokens and adds that Claude account to the pool. */
export const connectPoolAccount = createServerFn({ method: 'POST' })
	.inputValidator((formData: FormData) => formData)
	.handler(async ({ data: formData }) => {
		const user = await requirePoolUser()
		const field = (name: string) => String(formData.get(name) ?? '').slice(0, 1024)
		await connectClaudeAccount(user.id, { state: field('state'), verifier: field('verifier') }, field('code'))
	})

/** Takes a Claude account out of the pool; its usage history stays. */
export const disconnectPoolAccount = createServerFn({ method: 'POST' })
	.inputValidator((formData: FormData) => formData)
	.handler(async ({ data: formData }) => {
		const user = await requireUser()
		await db
			.update(claudeAccounts)
			.set({ oauthSealed: null })
			.where(and(eq(claudeAccounts.id, String(formData.get('accountId'))), eq(claudeAccounts.userId, user.id)))
	})
