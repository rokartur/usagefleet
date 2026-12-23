import { requestLocale } from '@usagefleet/shared/i18n'
import { siteUrl } from '@usagefleet/shared/site'
import { poolUsed } from '@usagefleet/shared/usage/pool'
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
	pollGrokPoolLogin,
	poolLoginInput,
	prioritizePoolAccount,
	pushEndpointInput,
	pushInput,
	revokeDevice,
	savePushSubscription,
	setDeviceBlocking,
	setDeviceNotifyMode,
	setDevicePool,
	startGrokPoolLogin,
	startPoolLogin,
	updateGroup,
} from '../lib/actions'
import {
	backfillUngroupedDevices,
	enforceGroups,
	ensureSettings,
	getDashboardAnalysis,
	getDashboardOverview,
	getHistory,
	getPastWindows,
	getLiveDashboards,
	listDevices,
	listGroups,
	toDashboardDTO,
} from '../lib/data'
import { deviceLimit } from '../lib/device-limit'
import { isAdminEmail, signupEnabled } from '../lib/flags'
import { poolAccounts, refreshPoolReadings } from '../lib/pool'
import { pushPublicKey, RESET_PUSH_MIN_PCT } from '../lib/reset-push'
import { getSession } from '../lib/session'
import { answerPlainJson, userModule, webModule } from '../lib/web-module'

/** Form posts: the handler reads `request.formData()` itself, so Elysia must not parse the body first. */
const FORM = { parse: 'none' } as const

/** What the login page branches on before anyone signs in. */
export const publicWebRoutes = webModule('/api/web').get('/session', async ({ request }) => ({
	signedIn: Boolean(await getSession(request)),
	signupEnabled: signupEnabled(),
}))

// Only decides whether the nav link renders. The admin routes re-check.
function shell(user: { email: string; viewer: boolean }) {
	return { email: user.email, isAdmin: !user.viewer && isAdminEmail(user.email), viewer: user.viewer }
}

export const userWebRoutes = userModule('/api/web')
	.get('/shell', ({ user }) => shell(user))
	// A tab opened before /dashboard/live existed reloads this every minute, and reads this
	// shape. Nothing in the current web client calls it.
	.get('/dashboard', async ({ user }) => {
		const [{ accounts, history }, pool] = await Promise.all([getDashboardOverview(user.id), poolView(user.id)])
		const setup = accounts.some(a => a.dash.connected) ? null : await setupState(user.id)
		return { accounts, history, pool: pool?.accounts ?? [], setup }
	})
	.get('/dashboard/live', async ({ user }) => {
		const [dashboards, pool] = await Promise.all([getLiveDashboards(user.id), poolView(user.id)])
		// Only a never-reported account sees the setup rail, so this extra query costs
		// nothing once data is flowing.
		const setup = dashboards.some(d => d.connected) ? null : await setupState(user.id)
		return { shell: shell(user), accounts: dashboards.map(toDashboardDTO), pool: pool?.accounts ?? [], setup }
	})
	.get('/dashboard/history', async ({ user, request, set }) => {
		const history = await getHistory(user.id)
		answerPlainJson({ request, set })
		return history
	})
	.get('/dashboard/windows', ({ user }) => getPastWindows(user.id))
	// Keep the combined endpoint for tabs opened before the split.
	.get('/dashboard/analysis', ({ user }) => getDashboardAnalysis(user.id))
	.get('/fleet', ({ user }) => fleetData(user.id))
	.get('/account', async ({ user }) => ({
		email: user.email,
		isAdmin: !user.viewer && isAdminEmail(user.email),
		pushKey: pushPublicKey(),
		pushMinPct: RESET_PUSH_MIN_PCT,
		pool: await poolView(user.id),
		siteUrl: siteUrl(),
	}))
	.post('/groups/create', FORM, async ({ user, request }) => createGroup(user, await request.formData()))
	.post('/groups/update', FORM, async ({ user, request }) => updateGroup(user, await request.formData()))
	.post('/groups/delete', FORM, async ({ user, request }) => deleteGroup(user, await request.formData()))
	.post('/devices/create', { body: deviceInput }, ({ user, body, request }) =>
		createDevice(user, body, requestLocale(request.headers)),
	)
	.post('/devices/group', FORM, async ({ user, request }) => assignDeviceGroup(user, await request.formData()))
	.post('/devices/blocking', FORM, async ({ user, request }) => setDeviceBlocking(user, await request.formData()))
	.post('/devices/pool', FORM, async ({ user, request }) => setDevicePool(user, await request.formData()))
	.post('/devices/notify', FORM, async ({ user, request }) => setDeviceNotifyMode(user, await request.formData()))
	.post('/devices/revoke', FORM, async ({ user, request }) => revokeDevice(user, await request.formData()))
	.post('/accounts/hide', FORM, async ({ user, request }) => hideClaudeAccount(user, await request.formData()))
	.post('/push/save', { body: pushInput }, ({ user, body, request }) =>
		savePushSubscription(user, body, requestLocale(request.headers)),
	)
	.post('/push/delete', { body: pushEndpointInput }, ({ user, body }) => deletePushSubscription(user, body))
	.post('/pool/login', { body: poolLoginInput }, ({ user, body }) => startPoolLogin(user, body))
	.post('/pool/grok/start', ({ user }) => startGrokPoolLogin(user))
	.post('/pool/grok/poll', { body: grokPollInput }, ({ user, body }) => pollGrokPoolLogin(user, body))
	.post('/pool/connect', FORM, async ({ user, request }) => connectPoolAccount(user, await request.formData()))
	.post('/pool/priority', FORM, async ({ user, request }) => prioritizePoolAccount(user, await request.formData()))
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
	const [devices, storedGroups, limit, settings] = await Promise.all([
		listDevices(userId),
		listGroups(userId),
		deviceLimit(userId),
		ensureSettings(userId),
	])
	// An admin enforced blocking: show every group and device the way the split and GET /api/v1/limits read them.
	const enforced = settings.enforcedBlocking
	const groups = enforced ? enforceGroups(storedGroups) : storedGroups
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
		// Whether the pool switch means anything on this account: an admin enables the pool per user.
		pool: settings.poolEnabled,
	}
}

/** Null hides the section: the pool is off and holds no account the user could still disconnect. */
async function poolView(userId: string) {
	await refreshPoolReadings(userId)
	const [settings, accounts] = await Promise.all([ensureSettings(userId), poolAccounts(userId)])
	if (!settings.poolEnabled && accounts.length === 0) {
		return null
	}
	const now = new Date()
	const providers = ['claude', 'codex', 'grok'] as const
	return {
		accounts: accounts.map(a => ({
			hasFiveHour: a.fiveHourPct !== null,
			id: a.id,
			name: a.email ?? a.orgName ?? a.id,
			provider: a.provider,
			resetsAt: a.fiveHourResetsAt && a.fiveHourResetsAt > now ? a.fiveHourResetsAt.toISOString() : null,
			weekResetsAt: a.sevenDayResetsAt && a.sevenDayResetsAt > now ? a.sevenDayResetsAt.toISOString() : null,
			...poolUsed([a], now),
		})),
		canAdd: settings.poolEnabled ? providers : [],
		// One provider's windows say nothing about another's, so each sums on its own.
		used: providers.flatMap(provider => {
			const own = accounts.filter(a => a.provider === provider)
			return own.length > 0
				? [
						{
							manual: own.some(a => a.poolPriority !== null),
							count: own.length,
							hasFiveHour: own.some(a => a.fiveHourPct !== null),
							provider,
							...poolUsed(own, now),
						},
					]
				: []
		}),
	}
}
