export const PUSH_WORKER = '/sw.js'

/** This browser's reset-push subscription, or null. It outlives the session that made it, so
 *  whoever reads it checks it against the signed-in account (ResetPushToggle). */
export async function currentPushSubscription() {
	if (!('serviceWorker' in navigator)) {
		return null
	}
	const registration = await navigator.serviceWorker.getRegistration(PUSH_WORKER)
	return (await registration?.pushManager.getSubscription()) ?? null
}

/** Ends this browser's reset pushes without the server: the endpoint dies with the subscription,
 *  and the server drops the row the first time the push service reports it gone. */
export async function unsubscribeHere() {
	const sub = await currentPushSubscription().catch(() => null)
	await sub?.unsubscribe().catch(() => false)
}
