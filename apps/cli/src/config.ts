import {
	defaultAgentSessionsDir,
	defaultDesktopSessionsDir,
	defaultJcodeSessionsDir,
	defaultPiSessionsDirs,
	defaultPjSessionsDir,
	defaultProjectsDir,
} from './paths.js'
import { readStore, storePath } from './store.js'
import type { Config } from './types.js'

/** Matches the server's BatchSchema `.max(1000)`. */
const MAX_BATCH = 1000

/** The hosted server, where a collector reports unless `login --endpoint` named another. */
export const DEFAULT_ENDPOINT = 'https://usagefleet.com'

/** The one server this collector talks to: the origin `login --endpoint` stored, else the
 *  hosted one. The request carries a device token and a log of what this machine is working
 *  on, so only `login` sets it: no env var or per-command flag can redirect it. */
export const endpoint = (file = readStore()): string => file.endpoint ?? DEFAULT_ENDPOINT

/** The origin of a `login --endpoint` value, or null when it is not an http(s) URL. */
export function parseEndpoint(raw: string): string | null {
	if (!URL.canParse(raw)) {
		return null
	}
	const url = new URL(raw)
	return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null
}

/** Resolve config from env first, then the stored settings (see store.ts). */
export function loadConfig(): Config {
	const file = readStore()
	const agentOnly = file.only === 'agent'
	// Use `||` (not `??`) so an empty-string env var falls back to the config
	// file — launchd/systemd units may inject empty USAGEFLEET_* values.
	const token = process.env.USAGEFLEET_TOKEN || file.token || ''
	if (!token) {
		throw new Error('USAGEFLEET_TOKEN is not set')
	}
	// Guard batch size: "0" (infinite loop), NaN (silent drop), fractional → 100.
	// Clamped to the server's own 1000-record cap, since a larger batch is
	// rejected as malformed and would cost the whole chunk a bisect to discover.
	const parsedBatch = Math.floor(positiveNumber(process.env.USAGEFLEET_BATCH, file.batch) ?? 100)
	const batchSize = Number.isFinite(parsedBatch) && parsedBatch > 0 ? Math.min(parsedBatch, MAX_BATCH) : 100
	return {
		// Kept even when the env names a token: the service unit bakes the default
		// one into USAGEFLEET_TOKEN, and bindings are what route around it.
		accountTokens: file.accountTokens ?? {},
		endpoint: endpoint(file),
		agentDir: resolveOptionalDir(process.env.USAGEFLEET_AGENT, file.agentDir, defaultAgentSessionsDir()),
		batchSize,
		desktopDir: agentOnly
			? null
			: resolveOptionalDir(process.env.USAGEFLEET_DESKTOP, file.desktopDir, defaultDesktopSessionsDir()),
		jcodeDir: agentOnly
			? null
			: resolveOptionalDir(process.env.USAGEFLEET_JCODE, file.jcodeDir, defaultJcodeSessionsDir()),
		logins: file.logins ?? {},
		only: file.only,
		piDirs: agentOnly ? [] : resolvePiDirs(process.env.USAGEFLEET_PI, file.piDir),
		pjDir: agentOnly ? null : resolveOptionalDir(process.env.USAGEFLEET_PJ, file.pjDir, defaultPjSessionsDir()),
		projectsDir: agentOnly ? null : process.env.USAGEFLEET_PROJECTS || file.projectsDir || defaultProjectsDir(),
		storePath: storePath(),
		token,
	}
}

/** The token that reports what `extId` (a Claude accountUuid) metered: the one
 *  `login` bound to that account, else the default. Without this a machine that
 *  switches Claude accounts files one account's usage in the other's fleet. */
export function tokenFor(cfg: Pick<Config, 'token' | 'accountTokens'>, extId: string | null | undefined): string {
	return (extId && cfg.accountTokens[extId]) || cfg.token
}

/** GET /api/v1/limits about `extId`'s budget, the account the asking harness runs on.
 *  Without one the server reads the account the device last reported. */
export function limitsUrl(origin: string, extId: string | null | undefined): string {
	return `${origin}/api/v1/limits${extId ? `?account=${encodeURIComponent(extId)}` : ''}`
}

/** env → file → nothing, for the numeric knobs (intervals, batch): an env
 *  value wins when present (empty string counts as unset, same `||` rule as
 *  loadConfig), and a non-positive or non-numeric candidate is skipped rather
 *  than trusted. */
export function positiveNumber(env?: string, fromFile?: number): number | null {
	for (const candidate of [env ? Number(env) : null, fromFile]) {
		if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
			return candidate
		}
	}
	return null
}

export function updateIntervalSeconds(fromFile?: number, env = process.env): number {
	const configured = positiveNumber(env.USAGEFLEET_UPDATE_INTERVAL, fromFile)
	const fast = env.GITHUB_TOKEN?.trim() || env.USAGEFLEET_FAST_UPDATES === '1'
	return Math.max(60, configured ?? (fast ? 5 * 60 : 6 * 60 * 60))
}

/** The off-switches (update, notifications): an env value wins when
 *  present — 0/false/off/no disable, anything else enables — otherwise `false`
 *  under the config-file key disables. */
export function flagOff(env?: string, fromFile?: boolean): boolean {
	if (env) {
		return /^(0|false|off|no)$/i.test(env.trim())
	}
	return fromFile === false
}

/** pi scan roots: env "off"/"0" disables, else a comma-separated env list, else
 *  the config file's string-or-array, else every auto-detected default. */
export function resolvePiDirs(env?: string, fromFile?: string | string[]): string[] {
	if (env === '0' || env?.toLowerCase() === 'off') {
		return []
	}
	const raw = env ? env.split(',') : Array.isArray(fromFile) ? fromFile : fromFile ? [fromFile] : null
	if (!raw) {
		return defaultPiSessionsDirs()
	}
	return [...new Set(raw.map(d => d.trim()).filter(d => d.length > 0))]
}

/** Optional scan root (USAGEFLEET_DESKTOP, USAGEFLEET_JCODE): env "off"/"0" disables, env or
 *  config-file path overrides, else the auto-detected default. */
function resolveOptionalDir(env: string | undefined, fromFile: string | undefined, fallback: string): string | null {
	if (env === '0' || env?.toLowerCase() === 'off') {
		return null
	}
	return env || fromFile || fallback
}
