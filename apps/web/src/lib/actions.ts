import { api, formAction, unwrap } from '@/lib/api'

// Client side of apps/server/src/lib/actions.ts and the routes in modules/web.ts.

export const createGroup = formAction('/api/web/groups/create')
export const updateGroup = formAction('/api/web/groups/update')
export const deleteGroup = formAction('/api/web/groups/delete')
export const assignDeviceGroup = formAction('/api/web/devices/group')
export const setDeviceBlocking = formAction('/api/web/devices/blocking')
export const setDeviceNotifyMode = formAction('/api/web/devices/notify')
export const revokeDevice = formAction('/api/web/devices/revoke')
export const hideClaudeAccount = formAction('/api/web/accounts/hide')
export const mergeProjects = formAction('/api/web/projects/merge')
export const unmergeProject = formAction('/api/web/projects/unmerge')
export const saveAdminKey = formAction('/api/web/admin-key/save')
export const removeAdminKey = formAction('/api/web/admin-key/remove')
export const connectPoolAccount = formAction('/api/web/pool/connect')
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
