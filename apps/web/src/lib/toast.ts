import type { ToastOptions, ToastStackApi } from '@rokartur/ui/toast-stack'

type ToastText = Pick<ToastOptions, 'title' | 'description'>

/** One toast that follows a promise: loading, then success or error in place. Rethrows so the caller can keep its form open. */
export async function toastPromise<T>(
	{ toast, update }: ToastStackApi,
	promise: Promise<T>,
	text: { loading: ToastText; success: ToastText; error: ToastText },
) {
	const id = toast({ ...text.loading, type: 'loading' })
	try {
		const result = await promise
		update(id, { ...text.success, type: 'success' })
		return result
	} catch (error) {
		update(id, { ...text.error, type: 'error' })
		throw error
	}
}
