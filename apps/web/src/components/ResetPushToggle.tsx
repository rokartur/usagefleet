import { useEffect, useState } from 'react'
import { Switch } from '@rokartur/ui/switch'
import { useToastStack } from '@rokartur/ui/toast-stack'
import { useTranslations } from 'use-intl'
import { savePushSubscription } from '@/lib/actions'
import { currentPushSubscription, dropPushSubscription, PUSH_WORKER } from '@/lib/push'

type PushState = 'loading' | 'unsupported' | 'blocked' | 'off' | 'on'

/** Reset pushes for this browser. The browser's own subscription is the source of truth,
 *  so the switch reads it rather than asking the server. */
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
		void currentPushSubscription().then(sub => setState(sub ? 'on' : 'off'))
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
