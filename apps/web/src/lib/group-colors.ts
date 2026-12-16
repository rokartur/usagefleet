/** Suggested colors stay legible as small dots on both themes and avoid
 * red and amber, which signal overruns and offline collectors. */
export const GROUP_COLORS = [
	{ hex: '#6366f1', name: 'Indigo' },
	{ hex: '#8b5cf6', name: 'Violet' },
	{ hex: '#d946ef', name: 'Fuchsia' },
	{ hex: '#ec4899', name: 'Pink' },
	{ hex: '#f97316', name: 'Orange' },
	{ hex: '#84cc16', name: 'Lime' },
	{ hex: '#10b981', name: 'Emerald' },
	{ hex: '#14b8a6', name: 'Teal' },
	{ hex: '#06b6d4', name: 'Cyan' },
	{ hex: '#3b82f6', name: 'Blue' },
	{ hex: '#64748b', name: 'Slate' },
] as const

/** Colour a brand-new group opens on, so two groups created in a row don't both
 *  land on the same default. */
export function randomGroupColor(): string {
	return GROUP_COLORS[Math.floor(Math.random() * GROUP_COLORS.length)].hex
}
