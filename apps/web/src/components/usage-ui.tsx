import { useEffect, useRef } from 'react'
import type { CSSProperties } from 'react'
import { ProgressRoot, ProgressTrack } from '@rokartur/ui/progress'
import { IconEye } from '@tabler/icons-react'
import { formatPctNumber, roundTenth } from '@usagefleet/shared/format'
import { cn } from 'cn'
import { animate, useReducedMotion } from 'motion/react'
import { useTranslations } from 'use-intl'

/**
 * A number that counts to its new value instead of jumping, so a background
 * refresh reads as movement rather than a silent swap. Text is written straight
 * to the node during the tween: React re-rendering per frame would be a whole
 * dashboard re-render per frame.
 *
 * Renders the formatted value on the server, animates only when it actually
 * changes, and honours prefers-reduced-motion.
 */
export function Num({
	value,
	format = String,
	className,
}: {
	value: number
	format?: (n: number) => string
	className?: string
}) {
	const ref = useRef<HTMLSpanElement>(null)
	/** Last value asked for, vs. what is actually painted right now: a value that
	 *  changes mid-tween has to carry on from the visible number, not jump. */
	const target = useRef(value)
	const painted = useRef(value)
	// Held in a ref so an inline formatter's identity can't retrigger the tween
	// effect and cut a running count short.
	const formatRef = useRef(format)
	const reduced = useReducedMotion()

	useEffect(() => {
		formatRef.current = format
	})

	useEffect(() => {
		const el = ref.current
		if (!el || target.current === value) {
			return
		}
		const from = painted.current
		target.current = value
		if (reduced) {
			painted.current = value
			el.textContent = formatRef.current(value)
			return
		}
		const controls = animate(from, value, {
			duration: 0.6,
			ease: [0.22, 1, 0.36, 1],
			onUpdate: v => {
				painted.current = v
				el.textContent = formatRef.current(v)
			},
		})
		return () => controls.stop()
	}, [value, reduced])

	return (
		<span ref={ref} className={cn('tabular-nums', className)}>
			{format(value)}
		</span>
	)
}

/** Every card in the dashboard: one radius, one border, one surface, one resting shadow. */
export const PANEL = 'min-w-0 rounded-surface border border-border bg-surface shadow-resting'

/** A dashboard panel: a header row with the title and its controls, ruled off from the body. */
export function Section({
	title,
	actions,
	children,
}: {
	title: React.ReactNode
	actions?: React.ReactNode
	children: React.ReactNode
}) {
	return (
		<section className={PANEL}>
			<div className='flex min-h-13 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border px-5 py-2.5'>
				<h2 className='text-sm font-medium'>{title}</h2>
				{actions}
			</div>
			<div className='p-5'>{children}</div>
		</section>
	)
}

/** Percentages are shown uncapped while the bar stops at full, so the number is
 *  what carries an overrun: paint it destructive once it reads 100%. Rounded
 *  like the printed value, so "100.0%" is never white. */
export const overrun = (pct: number) => (roundTenth(pct) >= 100 ? 'text-danger' : undefined)

/** Track end for a group against its slice: twice the slice, so the slice line sits mid-track and an overrun has room to show. */
export const SLICE_TRACK_MAX = 200

/** A group's bar takes the group's colour. No threshold colours: amber and red
 *  mean offline and overrun elsewhere, so nearness reads from the length and an
 *  overrun from the number beside it ({@link overrun}). */
export function UsageBar({ pct, color, className }: { pct: number; color?: string; className?: string }) {
	const t = useTranslations('dash.usage')
	const value = Math.min(100, Math.max(0, pct))
	return (
		<ProgressRoot value={value} aria-label={t('barLabel', { pct: formatPctNumber(value) })} className={className}>
			{/* The fill takes the group's colour and keeps it at 100%, where the library would turn it to success. */}
			<ProgressTrack
				className='[&>span]:bg-(--bar)!'
				style={{ '--bar': color ?? 'var(--accent)' } as CSSProperties}
			/>
		</ProgressRoot>
	)
}

/** Next to a group name: that group's percentage is of the whole account, not a slice. */
export function WatchOnlyMark() {
	const t = useTranslations('dash.groups')
	return (
		<span className='inline-flex shrink-0 text-secondary'>
			<IconEye className='size-3' aria-hidden />
			<span className='sr-only'>{t('watchOnly')}</span>
		</span>
	)
}
