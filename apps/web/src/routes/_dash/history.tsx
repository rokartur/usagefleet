import { SkeletonPlaceholder } from '@rokartur/ui/skeleton'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslations } from 'use-intl'
import { UsageExplorer } from '@/components/dashboard/UsageExplorer'
import { useAnalysis } from '@/hooks/use-analysis'
import { api } from '@/lib/api'

const loadHistory = () => api.dashboard.history.get()

export const Route = createFileRoute('/_dash/history')({
	component: HistoryPage,
})

function HistoryPage() {
	const t = useTranslations('common')
	const history = useAnalysis(loadHistory)
	return history ? <UsageExplorer history={history} /> : <SkeletonPlaceholder label={t('loading')} lines={8} />
}
