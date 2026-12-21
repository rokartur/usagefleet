// The dashboard imports this directly. Importing pool.ts would also load ArkType and the stream schemas.
import { roundTenth } from '../format'

export type PoolProvider = 'claude' | 'codex' | 'grok'

/** Brand names, the same in every locale. */
export const PROVIDER_NAMES: Record<PoolProvider, string> = { claude: 'Claude', codex: 'ChatGPT', grok: 'Grok' }

/**
 * A group's use of its slice of a pool of `n` accounts. `points` and `watchPoints` are in points of one
 * account, `slice` the group's fraction of the whole pool; without a slice, its plain share of the pool.
 */
export function poolBudgetPct(points: number, slice: number | undefined, watchPoints: number, n: number) {
	const share = points / n
	if (slice === undefined) {
		return roundTenth(share)
	}
	// Floor at 1% left, as groupBudgetPct: watch groups that ate the whole pool would divide by zero.
	const left = Math.max(0.01, 1 - watchPoints / (100 * n))
	return roundTenth(share / (slice * left))
}
