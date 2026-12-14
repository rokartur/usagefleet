import { useState, useTransition } from 'react'
import { Button } from '@rokartur/ui/button'
import { Dialog, DialogBody, DialogClose, DialogHeader, DialogPopup, DialogTrigger } from '@rokartur/ui/dialog'
import { useToastStack } from '@rokartur/ui/toast-stack'
import { useRouter } from '@tanstack/react-router'
import { useTranslations } from 'use-intl'
import type { FormAction } from '@/components/ActionForm'
import { toastPromise } from '@/lib/toast'

/** Confirm-then-run wrapper for the irreversible actions (revoke/delete). The
 *  action is invoked in a transition rather than by submitting a form inside
 *  the dialog, so the dialog stays mounted until the round-trip finishes. */
export function ConfirmAction({
	action,
	id,
	title,
	description,
	confirmLabel,
	successMessage,
	children,
}: {
	/** Action taking a FormData with a single `id` field; an array of ids posts it once per id. */
	action: FormAction
	id: string | string[]
	title: string
	description: string
	confirmLabel: string
	successMessage: string
	/** Trigger button content. */
	children: React.ReactNode
}) {
	const t = useTranslations('dash.actions')
	const [open, setOpen] = useState(false)
	const [pending, startTransition] = useTransition()
	const router = useRouter()
	const toast = useToastStack()
	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogTrigger render={<Button variant='ghost' size='sm' />}>{children}</DialogTrigger>
			<DialogPopup>
				<DialogHeader title={title} description={description} />
				<DialogBody className='flex justify-end gap-2'>
					<DialogClose render={<Button variant='secondary' disabled={pending} />}>{t('cancel')}</DialogClose>
					<Button
						variant='danger'
						loading={pending}
						onClick={() =>
							startTransition(async () => {
								const posts = [id].flat().map(one => {
									const fd = new FormData()
									fd.set('id', one)
									return action({ data: fd })
								})
								try {
									await toastPromise(
										toast,
										Promise.all(posts).then(() => router.invalidate()),
										{
											error: { description: t('retry'), title: t('failedTitle') },
											loading: { title: t('working') },
											success: { title: successMessage },
										},
									)
									setOpen(false)
								} catch {
									// The toast reports the error; keep the dialog open for retry.
								}
							})
						}
					>
						{confirmLabel}
					</Button>
				</DialogBody>
			</DialogPopup>
		</Dialog>
	)
}
