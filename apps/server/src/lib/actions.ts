import { randomUUID } from 'node:crypto'
import type { Locale } from '@usagefleet/shared/i18n'
import { MESSAGES } from '@usagefleet/shared/messages'
import { isNotifyMode } from '@usagefleet/shared/notify-modes'
import type { PoolProvider } from '@usagefleet/shared/usage/pool'
import { type } from 'arktype'
import { and, asc, eq, ne, sql } from 'drizzle-orm'
import { createTranslator } from 'use-intl'
import { db } from '../db'
import { anthropicAdminKeys, claudeAccounts, devices, groups, projectMerges, pushSubscriptions } from '../db/schema'
import { ADMIN_KEY_PREFIX, checkAdminKey, sealAdminKey } from './anthropic-admin'
import { ensureDefaultGroup, ensureSettings } from './data'
import { deviceLimit } from './device-limit'
import { generateDeviceToken } from './device-token'
import { providerAllowed } from './pool'
import {
	connectClaudeAccount,
	connectCodexAccount,
	pollGrokLogin,
	startClaudeLogin,
	startCodexLogin,
	startGrokLogin,
} from './pool-oauth'
import { isPushEndpoint } from './reset-push'
import { httpError } from './session'

/** Accept only a #rrggbb hex color; fall back to the default otherwise so a
 *  malformed value can't render a broken swatch or pollute stored data. */
function safeColor(v: string): string {
	return /^#[0-9a-fA-F]{6}$/.test(v) ? v : '#6366f1'
}

/** A group's slice weight from the form; the dialog's number input enforces the same range. */
function sliceWeight(value: unknown): number {
	const weight = Number(value)
	if (!Number.isInteger(weight) || weight < 1 || weight > 100) {
		throw httpError(400, 'Slice weight must be a whole number from 1 to 100')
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

/** Body of {@link createDevice}, one of the JSON actions: the route validates it.
 *
 *  Both ceilings are rejection limits, not storage limits, and they sit far above
 *  any real name so only abuse meets them. They bound what reaches the database
 *  and `ownedGroupId`, not what the server reads off the wire — this runs after
 *  the body has been received and parsed. */
export const deviceInput = type({ groupId: 'string <= 64 | null', name: 'string <= 256' })

/** Payload for {@link mergeProjects}. Paths are cwds the dashboard echoes back,
 *  so they share ingest's 512 ceiling; the count caps one oversized insert. */
const mergeInput = type({ name: 'string <= 256', paths: '(string <= 512)[] <= 1000' })

interface User {
	id: string
}

/** Count the user's groups (for the per-account cap). */
async function groupCount(userId: string): Promise<number> {
	const rows = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(groups)
		.where(eq(groups.ownerId, userId))
	return rows[0]?.n ?? 0
}

export async function createGroup(user: User, formData: FormData) {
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
}

/** Edit a group's color, name, slice weight, its two blocking switches and watch-only. */
export async function updateGroup(user: User, formData: FormData) {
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
}

export async function deleteGroup(user: User, formData: FormData) {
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
}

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

export async function assignDeviceGroup(user: User, formData: FormData) {
	const deviceId = String(formData.get('deviceId'))
	const raw = String(formData.get('groupId') ?? '')
	// Every device must belong to a group — fall back to the default rather than null.
	const owned = await ownedGroupId(user.id, raw === '' ? null : raw)
	const groupId = owned ?? (await ensureDefaultGroup(user.id)).id
	await db
		.update(devices)
		.set({ groupId })
		.where(and(eq(devices.id, deviceId), eq(devices.userId, user.id)))
}

/** Per-device kill switch for `usagefleet guard`: off = that machine is never
 *  refused a prompt, even when its group's blocking switches are on. */
export async function setDeviceBlocking(user: User, formData: FormData) {
	const deviceId = String(formData.get('deviceId'))
	// Unchecked switches aren't submitted, so absence means "off".
	await db
		.update(devices)
		.set({ blockingEnabled: formData.get('enabled') === 'on' })
		.where(and(eq(devices.id, deviceId), eq(devices.userId, user.id)))
}

/** Per-device desktop alert preset. The collector picks it up from its next limits
 *  read; a mode pinned in the machine's own config still wins. */
export async function setDeviceNotifyMode(user: User, formData: FormData) {
	const notifyMode = formData.get('notifyMode')
	if (!isNotifyMode(notifyMode)) {
		throw httpError(400, 'Unknown alert mode')
	}
	await db
		.update(devices)
		.set({ notifyMode })
		.where(and(eq(devices.id, String(formData.get('deviceId'))), eq(devices.userId, user.id)))
}

/** Creates a device + its API token. Returns the plaintext token ONCE. */
export async function createDevice(
	user: User,
	{ name, groupId }: typeof deviceInput.infer,
	locale: Locale,
): Promise<{ id: string; token: string }> {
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
		const t = createTranslator({ locale, messages: MESSAGES[locale], namespace: 'dash.limits' })
		throw httpError(402, t('deviceLimitReached', { limit: maxDevices }))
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
}

/** One-way: a device is either active or revoked, never removed.
 *
 *  Deleting it would take the usage history it reported with it, and a token
 *  that once existed should stay auditable. Revoked rows don't count toward
 *  the device limit, so keeping them costs the user nothing. */
export async function revokeDevice(user: User, formData: FormData) {
	const id = String(formData.get('id'))
	await db
		.update(devices)
		.set({ revoked: true })
		.where(and(eq(devices.id, id), eq(devices.userId, user.id)))
}

/** Drops an account with no live device off the dashboard; a device signing back in shows it again. */
export async function hideClaudeAccount(user: User, formData: FormData) {
	const id = String(formData.get('id'))
	await db
		.update(claudeAccounts)
		.set({ hiddenAt: new Date() })
		.where(and(eq(claudeAccounts.id, id), eq(claudeAccounts.userId, user.id)))
}

/** Fold project paths into one hand-named project. A path already merged
 *  elsewhere moves here, so re-merging a merged row renames or extends it. */
export async function mergeProjects(user: User, formData: FormData) {
	const data = mergeInput({ name: formData.get('name'), paths: formData.getAll('path') })
	if (data instanceof type.errors) {
		throw httpError(400, data.summary)
	}
	const name = safeName(data.name)
	const paths = [...new Set(data.paths)]
	if (!name || paths.length === 0) {
		return
	}
	await db
		.insert(projectMerges)
		.values(paths.map(path => ({ name, path, userId: user.id })))
		.onConflictDoUpdate({ set: { name }, target: [projectMerges.userId, projectMerges.path] })
}

/** Split a hand-made project back into its paths. */
export async function unmergeProject(user: User, formData: FormData) {
	const name = String(formData.get('name'))
	await db.delete(projectMerges).where(and(eq(projectMerges.userId, user.id), eq(projectMerges.name, name)))
}

/** A browser's PushSubscription.toJSON(). p256dh is a 65-byte key and auth 16 bytes, both base64url. */
export const pushInput = type({
	endpoint: 'string <= 1024',
	keys: { auth: '/^[A-Za-z0-9_-]{1,64}$/', p256dh: '/^[A-Za-z0-9_-]{1,128}$/' },
})

/** Browsers per user that may hold a reset push; each one is a POST per reset. */
const MAX_PUSH_SUBSCRIPTIONS = 20

/** Turn on reset pushes for the calling browser. */
export async function savePushSubscription(user: User, { endpoint, keys }: typeof pushInput.infer, locale: Locale) {
	if (!isPushEndpoint(endpoint)) {
		throw httpError(400, 'Not a known push service endpoint')
	}
	const [{ n } = { n: 0 }] = await db
		.select({ n: sql<number>`count(*)::int` })
		.from(pushSubscriptions)
		.where(and(eq(pushSubscriptions.userId, user.id), ne(pushSubscriptions.endpoint, endpoint)))
	if (n >= MAX_PUSH_SUBSCRIPTIONS) {
		throw httpError(400, `At most ${MAX_PUSH_SUBSCRIPTIONS} browsers can get reset notifications`)
	}
	const row = { auth: keys.auth, locale, p256dh: keys.p256dh, userId: user.id }
	await db
		.insert(pushSubscriptions)
		.values({ endpoint, ...row })
		.onConflictDoUpdate({ set: row, target: pushSubscriptions.endpoint })
}

/** Turn reset pushes off for the calling browser. */
export const pushEndpointInput = type({ endpoint: 'string <= 1024' })

export async function deletePushSubscription(user: User, { endpoint }: typeof pushEndpointInput.infer) {
	await db
		.delete(pushSubscriptions)
		.where(and(eq(pushSubscriptions.userId, user.id), eq(pushSubscriptions.endpoint, endpoint)))
}

/** Connect an Anthropic Console Admin API key. It is tried against Anthropic first, so a wrong key is never stored. */
export async function saveAdminKey(user: User, formData: FormData) {
	const adminKey = String(formData.get('adminKey') ?? '').trim()
	if (!adminKey.startsWith(ADMIN_KEY_PREFIX) || adminKey.length > 256) {
		throw httpError(400, 'Not an Anthropic Admin API key')
	}
	await checkAdminKey(adminKey)
	const row = { ciphertext: await sealAdminKey(adminKey), hint: adminKey.slice(-4) }
	await db
		.insert(anthropicAdminKeys)
		.values({ ...row, userId: user.id })
		.onConflictDoUpdate({ set: row, target: anthropicAdminKeys.userId })
}

export async function removeAdminKey(user: User) {
	await db.delete(anthropicAdminKeys).where(eq(anthropicAdminKeys.userId, user.id))
}

/** Refuses a user an admin has not switched the account pool on for, and a provider this server does not pool. */
async function requirePoolUser(userId: string, provider: PoolProvider) {
	const settings = await ensureSettings(userId)
	if (!settings.poolEnabled) {
		throw httpError(400, 'The account pool is not enabled for this account')
	}
	if (!providerAllowed(provider)) {
		throw httpError(400, 'Codex and Grok pools run on self-hosted servers only')
	}
}

export const poolLoginInput = type({ provider: "'claude' | 'codex'" })

/** Starts a Claude or ChatGPT sign-in for the pool. The browser holds the verifier until the code is pasted back. */
export async function startPoolLogin(user: User, { provider }: typeof poolLoginInput.infer) {
	await requirePoolUser(user.id, provider)
	return provider === 'claude' ? startClaudeLogin() : startCodexLogin()
}

/** Trades the pasted `code#state` (Claude) or redirect address (ChatGPT) for tokens and adds that account to the pool. */
export async function connectPoolAccount(user: User, formData: FormData) {
	const field = (name: string) => String(formData.get(name) ?? '').slice(0, 4096)
	const provider = field('provider') === 'codex' ? 'codex' : 'claude'
	await requirePoolUser(user.id, provider)
	const connect = provider === 'codex' ? connectCodexAccount : connectClaudeAccount
	await connect(user.id, { state: field('state'), verifier: field('verifier') }, field('code'))
}

/** Starts xAI's device login for the pool: the user confirms the code on xAI's page while the browser polls. */
export async function startGrokPoolLogin(user: User) {
	await requirePoolUser(user.id, 'grok')
	return startGrokLogin()
}

export const grokPollInput = type({ deviceCode: '0 < string <= 2000' })

/** One poll of a started Grok device login; adds the account once the user confirmed. */
export async function pollGrokPoolLogin(user: User, { deviceCode }: typeof grokPollInput.infer) {
	await requirePoolUser(user.id, 'grok')
	return pollGrokLogin(user.id, deviceCode)
}

/** Takes a Claude account out of the pool; its usage history stays. */
export async function disconnectPoolAccount(user: User, formData: FormData) {
	await db
		.update(claudeAccounts)
		.set({ oauthSealed: null })
		.where(and(eq(claudeAccounts.id, String(formData.get('accountId'))), eq(claudeAccounts.userId, user.id)))
}
