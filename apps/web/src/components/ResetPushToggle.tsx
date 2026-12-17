import { useEffect, useState } from 'react'
import { Switch } from '@rokartur/ui/switch'
import { useToastStack } from '@rokartur/ui/toast-stack'
import { useTranslations } from 'use-intl'
import { dropPushSubscription, savePushSubscription } from '@/lib/actions'
import { currentPushSubscription, PUSH_WORKER } from '@/lib/push'

type PushState = 'loading' | 'unsupported' | 'blocked' | 'off' | 'on'

/** Reset pushes for this browser. A subscription the browser holds may be one an earlier account
 *  left behind, so the switch shows on only once the server has stored it for this one. */
export function ResetPushToggle({ publicKey }: { publicKey: string }) {
	const t = useTranslations('dash.resetPush')
	const { toast } = useToastStack()
	const [state, setState] = useState<PushState>('loading')
	const [busy, setBusy] = useState(false)

	useEffect(() => {
		if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) {
			setState('unsupported')
			return
		}
		if (Notification.permission === 'denied') {
			setState('blocked')
			return
		}
		void claimSubscription().then(setState)
	}, [])

	async function toggle(on: boolean) {
		setBusy(true)
		try {
			setState(on ? await subscribe(publicKey) : await unsubscribe())
		} catch (error) {
			toast({ description: (error as Error).message, title: t('failed'), type: 'error' })
		} finally {
			setBusy(false)
		}
	}

	if (state === 'unsupported' || state === 'blocked') {
		return <p className='text-sm text-secondary'>{t(state)}</p>
	}
	return (
		<Switch
			label={t('label')}
			checked={state === 'on'}
			disabled={state === 'loading' || busy}
			onCheckedChange={toggle}
		/>
	)
}

/** Stores the browser's subscription under the signed-in account, or ends it when the server will not. */
async function claimSubscription(): Promise<PushState> {
	const sub = await currentPushSubscription()
	if (!sub) {
		return 'off'
	}
	try {
		await savePushSubscription({ data: sub.toJSON() })
		return 'on'
	} catch (error) {
		// Offline nothing is known and nothing is pushed either way; only the server's refusal ends it.
		if (error instanceof TypeError) {
			return 'on'
		}
		await sub.unsubscribe()
		return 'off'
	}
}

async function subscribe(publicKey: string): Promise<PushState> {
	const permission = await Notification.requestPermission()
	if (permission !== 'granted') {
		return permission === 'denied' ? 'blocked' : 'off'
	}
	await navigator.serviceWorker.register(PUSH_WORKER)
	const registration = await navigator.serviceWorker.ready
	const sub = await registration.pushManager.subscribe({
		applicationServerKey: publicKey,
		userVisibleOnly: true,
	})
	const { endpoint, keys } = sub.toJSON()
	try {
		await savePushSubscription({ data: { endpoint, keys } })
	} catch (error) {
		// A browser subscription the server never stored would show the switch on and push nothing.
		await sub.unsubscribe()
		throw error
	}
	return 'on'
}

async function unsubscribe(): Promise<PushState> {
	await dropPushSubscription()
	return 'off'
}
