import { SkeletonPlaceholder } from '@rokartur/ui/skeleton'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslations } from 'use-intl'
import { UsageExplorer } from '@/components/dashboard/UsageExplorer'
import { useAnalysis } from '@/hooks/use-analysis'

export const Route = createFileRoute('/_dash/history')({
	component: HistoryPage,
})

function HistoryPage() {
	const t = useTranslations('common')
	const analysis = useAnalysis()
	return analysis ? (
		<UsageExplorer history={analysis.history} />
	) : (
		<SkeletonPlaceholder label={t('loading')} lines={8} />
	)
}
