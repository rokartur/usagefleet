import type { LimitsReport } from './claude-limits.js'
import { limitsUrl, tokenFor } from './config.js'
import { parseNotifyMode } from './notifier.js'
import type { BatchPayload, Config, NotifyMode } from './types.js'

const MAX_ATTEMPTS = 6
const REQUEST_TIMEOUT_MS = 15_000

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => {
		setTimeout(resolve, ms)
	})
}

/** Why an upload failed, so the caller can decide whether to advance the offset.
 *  - "auth":      401/403 — token revoked/expired. Keep offset; data is valid and
 *                 must upload once a fresh token is configured. Surface loudly.
 *  - "invalid":   400/422 only — the server parsed the request and rejected the
 *                 records themselves as malformed. The ONLY case where advancing
 *                 past data is correct, because a re-POST would fail identically.
 *  - "plan":      402 — the device sits outside the account's device limit. Keep
 *                 offset; every other file answers the same, so the caller stops
 *                 the cycle instead of asking once per file.
 *  - "transient": everything else (404 wrong endpoint, 413 too large, 429, 5xx,
 *                 network, timeout). Keep offset and retry next cycle; do not
 *                 starve later files.
 *
 *  Classification is a whitelist on purpose: a status we did not anticipate must
 *  never destroy data. Getting this backwards silently shredded the usage history
 *  of every device parked outside its plan (the server answers those with 402). */
export type UploadFailure = 'auth' | 'invalid' | 'plan' | 'transient'

export type UploadResult = { ok: true; accepted?: number; duplicates?: number } | { ok: false; fatal: UploadFailure }

/**
 * POST a batch with exponential backoff + jitter. Returns ok on 2xx, otherwise a
 * classified failure so the caller advances or retains the file offset correctly.
 */
export async function uploadBatch(payload: BatchPayload, cfg: Config): Promise<UploadResult> {
	// Empty batches only refresh device status. The next heartbeat is their retry.
	const retries = payload.records.length ? MAX_ATTEMPTS : 0
	let delay = 1000
	for (let attempt = 0; attempt <= retries; attempt++) {
		let res: Response | null = null
		try {
			res = await fetch(`${cfg.endpoint}/api/v1/usage`, {
				body: wireBody(payload),
				headers: {
					'content-type': 'application/json',
					'x-api-key': tokenFor(cfg, payload.accountExtId),
				},
				method: 'POST',
				redirect: 'error',
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			})
		} catch {
			res = null // network error / timeout → retry
		}

		if (res && res.ok) {
			const body = (await res.json().catch(() => null)) as { accepted?: unknown; duplicates?: unknown } | null
			// Field by field: the counts are printed, and a spread would carry whatever else the server sent.
			return { ok: true, accepted: count(body?.accepted), duplicates: count(body?.duplicates) }
		}
		// Non-retryable 4xx (except 429): no amount of retrying inside this cycle
		// changes the answer, so classify and hand it back to the caller now.
		if (res && res.status >= 400 && res.status < 500 && res.status !== 429) {
			return { fatal: classifyClientError(res.status), ok: false }
		}

		const fallback = Math.min(delay, 60_000) + Math.floor(Math.random() * 500)
		if (attempt < retries) {
			await sleep(retryAfterMs(res?.headers.get('retry-after'), fallback))
		}
		delay *= 2
	}
	return { fatal: 'transient', ok: false }
}

/** The batch as it travels: without each record's `cwd`. The server stores no working directory,
 *  and a path can name a client or a project, so it stays on this machine. */
export function wireBody(payload: BatchPayload): string {
	return JSON.stringify(payload, (key, value: unknown) => (key === 'cwd' ? undefined : value))
}

/** Map a non-OK status to a failure kind. uploadBatch only ever passes a 4xx it
 *  has already decided not to retry; postLimits passes anything, and the 5xx/429
 *  fall-through to 'transient' is the answer it wants. */
function classifyClientError(status: number): UploadFailure {
	if (status === 401 || status === 403) {
		return 'auth'
	}
	if (status === 400 || status === 422) {
		return 'invalid'
	}
	if (status === 402) {
		return 'plan'
	}
	return 'transient' // 404, 408, 413, … — the data is fine
}

function count(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Parse a Retry-After header (delta-seconds OR HTTP-date), clamped to [0, 60s]. */
function retryAfterMs(header: string | null | undefined, fallback: number): number {
	if (!header) {
		return fallback
	}
	let wait: number
	const secs = Number(header)
	if (Number.isFinite(secs)) {
		wait = secs * 1000
	} else {
		const when = Date.parse(header)
		if (!Number.isFinite(when)) {
			return fallback
		}
		wait = when - Date.now()
	}
	return Math.min(Math.max(wait, 0), 60_000) + Math.floor(Math.random() * 500)
}

/** Report the account's real limit utilization to the server. Shares uploadBatch's
 *  failure vocabulary so a plan wall reads as one on this leg too: it runs every
 *  cycle even when no usage records moved, so collapsing 402 to a bare failure
 *  would log an unactionable warning forever. Single-shot by design — a stale
 *  reading is worth less than the next cycle's fresh one. */
export async function postLimits(report: LimitsReport, cfg: Config): Promise<'ok' | UploadFailure> {
	try {
		const res = await fetch(`${cfg.endpoint}/api/v1/limits`, {
			body: JSON.stringify(report),
			headers: {
				'content-type': 'application/json',
				'x-api-key': tokenFor(cfg, report.account?.extId),
			},
			method: 'POST',
			redirect: 'error',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		})
		return res.ok ? 'ok' : classifyClientError(res.status)
	} catch {
		return 'transient'
	}
}

/** The device's group slice from GET /api/v1/limits: the numbers the dashboard
 *  shows for it, which differ from the account-wide reading whenever the account
 *  is shared. `group` is null for a device with no group, whose percentages are 0. */
export interface GroupLimits {
	group: string | null
	sessionPct: number
	weeklyPct: number
	/** The alert mode set for this device on the Devices page; null from an older server. */
	notifyMode: NotifyMode | null
}

/** Null when the server cannot answer (offline, rejected, older than this field). */
export async function fetchGroupLimits(cfg: Config, accountExtId?: string): Promise<GroupLimits | null> {
	try {
		const res = await fetch(limitsUrl(cfg.endpoint, accountExtId), {
			headers: { 'x-api-key': tokenFor(cfg, accountExtId) },
			redirect: 'error',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		})
		if (!res.ok) {
			return null
		}
		const body = (await res.json()) as Partial<GroupLimits> | null
		if (typeof body?.sessionPct !== 'number' || typeof body.weeklyPct !== 'number') {
			return null
		}
		return {
			group: body.group ?? null,
			notifyMode: parseNotifyMode(body.notifyMode),
			sessionPct: body.sessionPct,
			weeklyPct: body.weeklyPct,
		}
	} catch {
		return null
	}
}
