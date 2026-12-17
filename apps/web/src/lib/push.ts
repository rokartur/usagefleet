import { deletePushSubscription } from '@/lib/actions'

export const PUSH_WORKER = '/sw.js'

/** This browser's reset-push subscription, the source of truth for whether it is on. */
export async function currentPushSubscription() {
	if (!('serviceWorker' in navigator)) {
		return null
	}
	const registration = await navigator.serviceWorker.getRegistration(PUSH_WORKER)
	return (await registration?.pushManager.getSubscription()) ?? null
}

/** Ends this browser's reset pushes, on the server first: a row left there would keep pushing
 *  to an endpoint the browser has dropped until the push service reports it gone. */
export async function dropPushSubscription() {
	const sub = await currentPushSubscription()
	if (sub) {
		await deletePushSubscription({ data: { endpoint: sub.endpoint } })
		await sub.unsubscribe()
	}
}
