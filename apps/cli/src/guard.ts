import { detectClaudeAccount } from './claude-account.js'
import { limitsUrl, loadConfig, tokenFor } from './config.js'
import type { Config, Harness } from './types.js'

/** Hooks run on the interactive path — a slow/hung server must not stall a
 *  prompt for long. On timeout we fail open (see {@link runGuard}). */
const TIMEOUT_MS = 5000

/** The parts of GET /api/v1/limits that decide whether a prompt may proceed.
 *  Every field is optional: a server older than this feature simply omits them,
 *  which reads as "not blocked". */
export interface GuardView {
	group?: string | null
	blocked?: boolean
	blockedWindow?: 'session' | 'weekly' | null
	/** Label ("Fable") when a per-model limit tripped rather than an account-wide one. */
	blockedModel?: string | null
	blockedPct?: number | null
	blockedUntil?: string | null
}

/**
 * The message shown to the user when the prompt is refused, or null to let it
 * through. Only an explicit `blocked: true` blocks — anything unexpected
 * (missing fields, old server, junk) falls through to null on purpose, so a
 * tracker problem can never stop someone from working.
 */
export function blockMessage(view: GuardView): string | null {
	if (view.blocked !== true) {
		return null
	}
	const window = view.blockedWindow === 'weekly' ? 'weekly' : '5h'
	const limit = view.blockedModel ? `${view.blockedModel} ${window}` : window
	const s = (view.blockedPct ?? 100).toFixed(1)
	const pct = s.endsWith('.0') ? s.slice(0, -2) : s
	const group = view.group ? `"${view.group}"` : 'this group'
	const until = view.blockedUntil ? new Date(view.blockedUntil) : null
	const resets =
		until && !Number.isNaN(until.getTime())
			? ` Resets ${until.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}.`
			: ''
	return `usagefleet: ${group} has used ${pct}% of its ${limit} budget, so new prompts are blocked.${resets}`
}

/**
 * Exit code for `usagefleet guard`, the Claude Code `UserPromptSubmit` hook, pi's
 * `input` extension and jcode's `pre_tool` gate: 2 refuses (stderr is shown),
 * 0 lets it through. Prints nothing on stdout: Claude Code injects a hook's stdout
 * into the model's context. `harness` picks the account asked about, since pi or
 * jcode can run on another subscription than Claude Code on the same machine.
 */
export async function runGuard(harness: Harness = 'claude'): Promise<number> {
	let cfg: Config
	try {
		cfg = loadConfig()
	} catch {
		// The hook is installed but the token is gone: refuse, or deleting the token would switch the guard off.
		process.stderr.write(
			'usagefleet: no device token on this machine, so new prompts are blocked. Run `usagefleet login`.\n',
		)
		return 2
	}

	// A running client may still have the removed hook cached. Agent uses its own plugin.
	if (cfg.only === 'agent') {
		return 0
	}
	const extId = harness === 'claude' ? detectClaudeAccount()?.extId : cfg.logins[harness]
	let view: GuardView | null
	try {
		const res = await fetch(limitsUrl(extId), {
			headers: { 'x-api-key': tokenFor(cfg, extId) },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		})
		if (!res.ok) {
			return 0
		}
		view = (await res.json()) as GuardView | null
	} catch {
		return 0 // offline / timeout / bad JSON — fail open
	}

	// A 200 whose body is literally `null` has to fail open like every other
	// unexpected shape. Reading `.blocked` off it here would throw past the
	// try above and out of runGuard, which is the one thing this must never do.
	const msg = blockMessage(view ?? {})
	if (!msg) {
		return 0
	}
	process.stderr.write(`${msg}\n`)
	return 2
}
