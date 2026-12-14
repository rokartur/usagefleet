import { SkeletonPlaceholder } from '@rokartur/ui/skeleton'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslations } from 'use-intl'
import { PastWindows } from '@/components/dashboard/WindowHistory'
import { useAnalysis } from '@/hooks/use-analysis'
import { api, unwrap } from '@/lib/api'

export const Route = createFileRoute('/_dash/windows')({
	// The live cards name each account and say whether it has a 5-hour window.
	loader: () => unwrap(api.dashboard.live.get()),
	component: WindowsPage,
})

function WindowsPage() {
	const t = useTranslations('common')
	const { accounts } = Route.useLoaderData()
	const analysis = useAnalysis()
	return analysis ? (
		<PastWindows accounts={accounts} windows={analysis.windows} />
	) : (
		<SkeletonPlaceholder label={t('loading')} lines={8} />
	)
}
