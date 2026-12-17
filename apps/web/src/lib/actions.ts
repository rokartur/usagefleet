import { api, formAction, unwrap } from '@/lib/api'
import { currentPushSubscription } from '@/lib/push'

// Client side of apps/server/src/lib/actions.ts and the routes in modules/web.ts.

export const createGroup = formAction('/api/web/groups/create')
export const updateGroup = formAction('/api/web/groups/update')
export const deleteGroup = formAction('/api/web/groups/delete')
export const assignDeviceGroup = formAction('/api/web/devices/group')
export const setDeviceBlocking = formAction('/api/web/devices/blocking')
export const setDeviceNotifyMode = formAction('/api/web/devices/notify')
export const setDevicePool = formAction('/api/web/devices/pool')
export const revokeDevice = formAction('/api/web/devices/revoke')
export const hideClaudeAccount = formAction('/api/web/accounts/hide')
export const connectPoolAccount = formAction('/api/web/pool/connect')
export const prioritizePoolAccount = formAction('/api/web/pool/priority')
export const disconnectPoolAccount = formAction('/api/web/pool/disconnect')

/** Creates a device + its API token. Returns the plaintext token ONCE. */
export function createDevice({ data }: { data: { groupId: string | null; name: string } }) {
	return unwrap(api.devices.create.post(data))
}

/** The server validates the shape; a field the browser left out fails there. */
export async function savePushSubscription({ data }: { data: PushSubscriptionJSON }) {
	await unwrap(
		api.push.save.post({
			endpoint: data.endpoint ?? '',
			keys: { auth: data.keys?.auth ?? '', p256dh: data.keys?.p256dh ?? '' },
		}),
	)
}

export async function deletePushSubscription({ data }: { data: { endpoint: string } }) {
	await unwrap(api.push.delete.post(data))
}

/** Ends this browser's reset pushes, on the server first: a row left there keeps pushing until the
 *  push service reports the endpoint gone. The browser's side ends even when the server's fails, or
 *  the account that signed out would go on notifying whoever uses the browser next. */
export async function dropPushSubscription() {
	const sub = await currentPushSubscription()
	if (!sub) {
		return
	}
	try {
		await deletePushSubscription({ data: { endpoint: sub.endpoint } })
	} finally {
		await sub.unsubscribe()
	}
}

/** Starts a Claude or ChatGPT sign-in for the pool. The browser holds the verifier until the code is pasted back. */
export function startPoolLogin({ data }: { data: { provider: 'claude' | 'codex' } }) {
	return unwrap(api.pool.login.post(data))
}

/** Starts xAI's device login for the pool. */
export function startGrokPoolLogin() {
	return unwrap(api.pool.grok.start.post())
}

/** One poll of a started Grok device login. */
export function pollGrokPoolLogin({ data }: { data: { deviceCode: string } }) {
	return unwrap(api.pool.grok.poll.post(data))
}
