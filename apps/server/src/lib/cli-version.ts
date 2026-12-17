import { type } from 'arktype'

// Fresh for six hours, so a version npm published reaches requests within the day.
const FRESH_MS = 6 * 3_600_000
// A failed check (npm down, junk answer) is retried soon rather than pinning the old version for hours.
const RETRY_MS = 5 * 60_000
// A forced check (the provider just refused our version) at most this often.
const FORCE_MIN_MS = 60_000

interface Entry {
	value: string
	checkedAt: number
	nextCheckAt: number
	flight: Promise<void> | null
}

const versions = new Map<string, Entry>()

export interface Cli {
	fallback: string
	npm: string
}

/**
 * The version npm lists as latest for a CLI. A request waits on npm only for the first check:
 * after that a stale version is refreshed in the background. `force` (the provider answered 426) waits for a
 * new check. While npm is out of reach the last version it gave stands, else `fallback`.
 */
export async function cliVersion(cli: Cli, { force = false } = {}): Promise<string> {
	let entry = versions.get(cli.npm)
	if (!entry) {
		entry = { checkedAt: 0, flight: null, nextCheckAt: 0, value: cli.fallback }
		versions.set(cli.npm, entry)
	}
	const now = Date.now()
	if (force && now - entry.checkedAt >= FORCE_MIN_MS) {
		await check(cli.npm, entry)
	} else if (now >= entry.nextCheckAt) {
		const flight = check(cli.npm, entry)
		// Only the first check is waited on, so a server never starts on a stale fallback when npm is up.
		if (entry.checkedAt === 0) {
			await flight
		}
	}
	return entry.value
}

function check(npm: string, entry: Entry): Promise<void> {
	entry.flight ??= refresh(npm, entry).finally(() => {
		entry.flight = null
	})
	return entry.flight
}

async function refresh(npm: string, entry: Entry): Promise<void> {
	const version = await latestVersion(npm)
	entry.checkedAt = Date.now()
	if (version) {
		entry.value = version
	}
	entry.nextCheckAt = entry.checkedAt + (version ? FRESH_MS : RETRY_MS)
}

async function latestVersion(npm: string): Promise<string | null> {
	const res = await fetch(`https://registry.npmjs.org/${npm}/latest`, { signal: AbortSignal.timeout(5000) }).catch(
		() => null,
	)
	const json: unknown = res?.ok ? await res.json().catch(() => null) : null
	// Strict shape: the value goes into request headers.
	return type({ version: /^\d+\.\d+\.\d+$/ }).allows(json) ? json.version : null
}
