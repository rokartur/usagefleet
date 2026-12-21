import { useEffect } from 'react'
import { useRouter } from '@tanstack/react-router'
import { visibleRefresh } from '@/lib/visible-refresh'

/** Periodically re-runs the current route's loaders so pages
 *  (devices last-seen, group counts, …) stay live without a manual reload. */
export function AutoRefresh({ intervalMs = 10_000 }: { intervalMs?: number }) {
	const router = useRouter()

	useEffect(() => visibleRefresh(intervalMs, () => router.invalidate()), [router, intervalMs])

	return null
}
