import { SkeletonPlaceholder } from '@rokartur/ui/skeleton'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslations } from 'use-intl'
import { PastWindows } from '@/components/dashboard/WindowHistory'
import { useAnalysis } from '@/hooks/use-analysis'
import { api } from '@/lib/api'

const loadWindows = () => api.dashboard.windows.get()

export const Route = createFileRoute('/_dash/windows')({
	component: WindowsPage,
})

function WindowsPage() {
	const t = useTranslations('common')
	const analysis = useAnalysis(loadWindows)
	return analysis ? (
		<PastWindows accounts={analysis.accounts} windows={analysis.windows} />
	) : (
		<SkeletonPlaceholder label={t('loading')} lines={8} />
	)
}
