import { cn } from 'cn'

// @rokartur/ui's Button renders only a <button>; a router Link that should look like one takes these, copied from its variants.
const variants = {
	primary: 'border-foreground bg-foreground text-background hover:opacity-91 hover:shadow-resting active:opacity-84',
	secondary:
		'border-border bg-surface text-foreground hover:bg-surface-muted hover:shadow-resting active:bg-surface-pressed',
	ghost: 'border-transparent text-secondary hover:bg-surface-muted hover:text-foreground active:bg-surface-pressed active:text-foreground',
}

const sizes = {
	sm: 'min-h-control-sm px-2.5',
	md: 'min-h-control-md px-3',
	lg: 'min-h-control-lg px-4',
}

export function buttonClassName({
	variant = 'primary',
	size = 'md',
	className,
}: { variant?: keyof typeof variants; size?: keyof typeof sizes; className?: string } = {}) {
	return cn(
		'inline-flex press items-center justify-center gap-1.5 rounded-control border text-sm font-medium whitespace-nowrap',
		variants[variant],
		sizes[size],
		className,
	)
}
