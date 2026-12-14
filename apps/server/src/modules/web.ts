import { requestLocale } from '@usagefleet/shared/i18n'
import { siteUrl } from '@usagefleet/shared/site'
import { poolUsed } from '@usagefleet/shared/usage/pool'
import { eq } from 'drizzle-orm'
import { db } from '../db'
import { anthropicAdminKeys, consoleSpend } from '../db/schema'
import {
	assignDeviceGroup,
	connectPoolAccount,
	createDevice,
	createGroup,
	deleteGroup,
	deletePushSubscription,
	deviceInput,
	disconnectPoolAccount,
	grokPollInput,
	hideClaudeAccount,
	mergeProjects,
	pollGrokPoolLogin,
	poolLoginInput,
	pushEndpointInput,
	pushInput,
	removeAdminKey,
	revokeDevice,
	saveAdminKey,
	savePushSubscription,
	setDeviceBlocking,
	setDeviceNotifyMode,
	startGrokPoolLogin,
	startPoolLogin,
	unmergeProject,
	updateGroup,
} from '../lib/actions'
import { apiKeySpend } from '../lib/anthropic-admin'
import {
	backfillUngroupedDevices,
	enforceGroup,
	ensureSettings,
	getDashboardOverview,
	listDevices,
	listGroups,
	loadDevicesWithAccounts,
	slottedGroups,
} from '../lib/data'
import { deviceLimit } from '../lib/device-limit'
import { isAdminEmail, signupEnabled } from '../lib/flags'
import { poolAccounts, providerAllowed } from '../lib/pool'
import { pushPublicKey, RESET_PUSH_MIN_PCT } from '../lib/reset-push'
import { getSession } from '../lib/session'
import { userModule, webModule } from '../lib/web-module'

/** Form posts: the handler reads `request.formData()` itself, so Elysia must not parse the body first. */
const FORM = { parse: 'none' } as const

/** What the login page branches on before anyone signs in. */
export const publicWebRoutes = webModule('/api/web').get('/session', async ({ request }) => ({
	signedIn: Boolean(await getSession(request)),
	signupEnabled: signupEnabled(),
}))

export const userWebRoutes = userModule('/api/web')
	// Only decides whether the nav link renders; the admin routes re-check.
	.get('/shell', ({ user }) => ({ email: user.email, isAdmin: isAdminEmail(user.email) }))
	.get('/dashboard', async ({ user }) => {
		const { accounts, history } = await getDashboardOverview(user.id)
		// Only a never-reported account sees the setup rail, so this extra query costs
		// nothing once data is flowing.
		const setup = accounts.some(a => a.dash.connected) ? null : await setupState(user.id)
		return { accounts, history, setup }
	})
	.get('/fleet', ({ user }) => fleetData(user.id))
	.get('/account', async ({ user }) => ({
		email: user.email,
		isAdmin: isAdminEmail(user.email),
		pushKey: pushPublicKey(),
		pushMinPct: RESET_PUSH_MIN_PCT,
		pool: await poolView(user.id),
		siteUrl: siteUrl(),
	}))
	.get('/api-keys', ({ user }) => apiKeysData(user.id))
	.post('/groups/create', FORM, async ({ user, request }) => createGroup(user, await request.formData()))
	.post('/groups/update', FORM, async ({ user, request }) => updateGroup(user, await request.formData()))
	.post('/groups/delete', FORM, async ({ user, request }) => deleteGroup(user, await request.formData()))
	.post('/devices/create', { body: deviceInput }, ({ user, body, request }) =>
		createDevice(user, body, requestLocale(request.headers)),
	)
	.post('/devices/group', FORM, async ({ user, request }) => assignDeviceGroup(user, await request.formData()))
	.post('/devices/blocking', FORM, async ({ user, request }) => setDeviceBlocking(user, await request.formData()))
	.post('/devices/notify', FORM, async ({ user, request }) => setDeviceNotifyMode(user, await request.formData()))
	.post('/devices/revoke', FORM, async ({ user, request }) => revokeDevice(user, await request.formData()))
	.post('/accounts/hide', FORM, async ({ user, request }) => hideClaudeAccount(user, await request.formData()))
	.post('/projects/merge', FORM, async ({ user, request }) => mergeProjects(user, await request.formData()))
	.post('/projects/unmerge', FORM, async ({ user, request }) => unmergeProject(user, await request.formData()))
	.post('/push/save', { body: pushInput }, ({ user, body, request }) =>
		savePushSubscription(user, body, requestLocale(request.headers)),
	)
	.post('/push/delete', { body: pushEndpointInput }, ({ user, body }) => deletePushSubscription(user, body))
	.post('/admin-key/save', FORM, async ({ user, request }) => saveAdminKey(user, await request.formData()))
	.post('/admin-key/remove', FORM, ({ user }) => removeAdminKey(user))
	.post('/pool/login', { body: poolLoginInput }, ({ user, body }) => startPoolLogin(user, body))
	.post('/pool/grok/start', ({ user }) => startGrokPoolLogin(user))
	.post('/pool/grok/poll', { body: grokPollInput }, ({ user, body }) => pollGrokPoolLogin(user, body))
	.post('/pool/connect', FORM, async ({ user, request }) => connectPoolAccount(user, await request.formData()))
	.post('/pool/disconnect', FORM, async ({ user, request }) => disconnectPoolAccount(user, await request.formData()))

/** Newest active device (the one just added, usually) and whether any device
 *  has ever reached the API — the two facts the setup rail branches on. */
async function setupState(userId: string) {
	const active = (await listDevices(userId)).filter(d => !d.revoked)
	return {
		deviceName: active[0]?.name ?? null,
		reportedEver: active.some(d => d.lastSeenAt !== null),
	}
}

async function fleetData(userId: string) {
	// Enforce the "every device is grouped" invariant before listing.
	await backfillUngroupedDevices(userId)
	const [devices, storedGroups, limit, settings, slotDevices] = await Promise.all([
		listDevices(userId),
		listGroups(userId),
		deviceLimit(userId),
		ensureSettings(userId),
		loadDevicesWithAccounts(userId),
	])
	// An admin enforced blocking: show every group and device the way the split and GET /api/v1/limits read them.
	const enforced = settings.enforcedBlocking
	const groups = enforced ? storedGroups.map(g => enforceGroup(g)) : storedGroups
	// Groups with a live device on an account split that account by weight. Stated
	// only when every account splits the same way, otherwise the dashboard names the
	// slice per account and one number here would contradict it.
	const accounts = new Set(slotDevices.filter(d => !d.revoked).flatMap(d => d.accountIds))
	const shares = new Set<number>()
	for (const account of accounts) {
		const onAccount = slotDevices.filter(d => d.accountIds.includes(account))
		const slotted = slottedGroups(onAccount, groups)
		shares.add(groups.filter(g => slotted.has(g.id)).reduce((parts, g) => parts + g.sliceWeight, 0))
	}
	return {
		devices: enforced
			? devices.map(d => ({
					...d,
					blockingEnabled: d.blockingEnabled || !groups.some(g => g.id === d.groupId && g.watchOnly),
				}))
			: devices,
		enforced,
		groups,
		limit,
		sliceShare: shares.size <= 1 ? Math.max(1, ...shares) : null,
	}
}

/** Null hides the section: the pool is off and holds no account the user could still disconnect. */
async function poolView(userId: string) {
	const [settings, accounts] = await Promise.all([ensureSettings(userId), poolAccounts(userId)])
	if (!settings.poolEnabled && accounts.length === 0) {
		return null
	}
	const now = new Date()
	const providers = (['claude', 'codex', 'grok'] as const).filter(providerAllowed)
	return {
		accounts: accounts.map(a => ({
			id: a.id,
			name: a.email ?? a.orgName ?? a.id,
			provider: a.provider,
			resetsAt: a.fiveHourResetsAt && a.fiveHourResetsAt > now ? a.fiveHourResetsAt.toISOString() : null,
			...poolUsed([a], now),
		})),
		canAdd: settings.poolEnabled ? providers : [],
		// One provider's windows say nothing about another's, so each sums on its own.
		used: providers.flatMap(provider => {
			const own = accounts.filter(a => a.provider === provider)
			return own.length > 0 ? [{ count: own.length, provider, ...poolUsed(own, now) }] : []
		}),
	}
}

async function apiKeysData(userId: string) {
	const [stored] = await db
		.select({ ciphertext: anthropicAdminKeys.ciphertext, hint: anthropicAdminKeys.hint })
		.from(anthropicAdminKeys)
		.where(eq(anthropicAdminKeys.userId, userId))
	if (!stored) {
		const [synced] = await db
			.select({ spend: consoleSpend.spend, syncedAt: consoleSpend.syncedAt })
			.from(consoleSpend)
			.where(eq(consoleSpend.userId, userId))
		return { hint: null, spend: synced?.spend ?? null, syncedAt: synced?.syncedAt ?? null, error: null }
	}
	try {
		return { hint: stored.hint, spend: await apiKeySpend(stored.ciphertext), syncedAt: null, error: null }
	} catch (error) {
		// A revoked key or an Anthropic outage still renders the page, so the key can be replaced.
		return {
			hint: stored.hint,
			spend: null,
			syncedAt: null,
			error: error instanceof Error ? error.message : String(error),
		}
	}
}
