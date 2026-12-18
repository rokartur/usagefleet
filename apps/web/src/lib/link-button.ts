import { buttonClass } from '@rokartur/ui/button'
import { cn } from 'cn'

export function buttonClassName({
	variant,
	size,
	className,
}: Parameters<typeof buttonClass>[0] & { className?: string } = {}) {
	return cn(buttonClass({ size, variant }), className)
}
