/**
 * Cache one in-flight promise per key for `ttlMs`.
 *
 * The *promise* is cached, not its value, so callers arriving during a flight
 * share it instead of stampeding the source — the case that matters here, since
 * both users (the all-time history scan, and the live dashboard behind both the
 * 5s poll and the collector's per-prompt guard) are expensive things a burst of
 * tabs or devices asks for at once. A flight still running is shared however old
 * it is: a cold load can outlast a short ttl, and a second one beside it takes
 * the same connections to compute the same answer. The statement timeout ends a
 * stuck one.
 *
 * A rejected entry is evicted as soon as it settles, so one blip cannot serve a
 * stuck error for the rest of the window. Expired entries are pruned on the way
 * past, so the map stays proportional to the keys in active use rather than
 * growing with every key ever seen.
 *
 * In-process only: it resets on restart and is per-instance, like the rate
 * limiter. Both current uses are caches, not correctness barriers, so a second
 * replica simply means a second flight.
 */
export function createPromiseCache<K, V>(ttlMs: number, load: (key: K) => Promise<V>) {
	const entries = new Map<K, { at: number; pending: boolean; value: Promise<V> }>()

	const settle = async (key: K, entry: { pending: boolean; value: Promise<V> }) => {
		try {
			await entry.value
			entry.pending = false
		} catch {
			// The caller holds the same promise and sees the error.
			entries.delete(key)
		}
	}

	const get = (key: K): Promise<V> => {
		const now = Date.now()
		const hit = entries.get(key)
		if (hit && (hit.pending || now - hit.at < ttlMs)) {
			return hit.value
		}

		for (const [k, entry] of entries) {
			if (!entry.pending && now - entry.at >= ttlMs) {
				entries.delete(k)
			}
		}

		const entry = { at: now, pending: true, value: load(key) }
		entries.set(key, entry)
		void settle(key, entry)
		return entry.value
	}

	// `size` exists so the prune above is testable at all: every other effect of
	// pruning is invisible from outside, because an expired entry is a miss with
	// or without it. Without this, "the map stays bounded" is an untestable claim.
	return Object.assign(get, { size: () => entries.size })
}
