import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join, sep } from 'node:path'
import {
	activeJcodeToken,
	agentClaudeLogins,
	detectClaudeAccount,
	piClaudeToken,
	tokenAccount,
} from './claude-account.js'
import type { ClaudeAccount } from './claude-account.js'
import { detectClaudeCreds, macKeychainDenied } from './claude-creds.js'
import { fetchLimits } from './claude-limits.js'
import type { LimitsReport } from './claude-limits.js'
import { endpoint } from './config.js'
import { listJcodeSessions, readJcodeSession } from './jcode.js'
import type { JcodeSource } from './jcode.js'
import { loadNotifyConfig, maybeNotify } from './notifier.js'
import { detectOs } from './os.js'
import { RELEASE_VERSION } from './release.js'
import { listJsonlFiles } from './scanner.js'
import type { DirCache } from './scanner.js'
import { readStore, updateStore } from './store.js'
import { tailFile } from './tailer.js'
import type { AccountSegment } from './tailer.js'
import type { Config, FileState, Harness, JcodeSessionState, Logins, UsageRecord, UsageSource } from './types.js'
import type { Log } from './ui.js'
import { tilde } from './ui.js'
import { fetchGroupLimits, postLimits, uploadBatch } from './uploader.js'
import type { UploadFailure } from './uploader.js'

/** Only files inside a `.../.claude/projects/...` subtree are real usage logs.
 *  Desktop session roots also hold `audit.jsonl` (a full duplicate of the same
 *  uuids) and other JSONL — restricting to this subtree mirrors Claude Code and
 *  avoids re-uploading every desktop record twice. */
const PROJECTS_SUBPATH = `${sep}.claude${sep}projects${sep}`

/** `status` shows the cached reading's age, so it stays within this of the last check. */
const LIMITS_CACHE_REFRESH_MS = 10 * 60_000

export interface CycleResult {
	files: number
	sent: number
	accepted: number
	duplicates: number
	failed: boolean
	/** Records the server rejected as malformed and we gave up on. Real data loss,
	 *  so it is counted and logged rather than folded into `failed`. */
	dropped: number
}

/**
 * One full scan: tail every JSONL file from its stored offset and re-read every
 * changed jcode session, upload new usage records (chunked to batchSize), and commit
 * each source's progress only after all its chunks are acknowledged (at-least-once;
 * the server dedups on uuid).
 */
export async function runOnce(
	cfg: Config,
	log: Log = () => {
		/* empty */
	},
	dirCache: DirCache = new Map(),
	tokenOwners = new Map<string, string>(),
	heartbeat?: { nextAt: number },
): Promise<CycleResult> {
	const { state } = readStore(cfg.storePath)

	// Each scan root is tagged with the app that owns it. Claude Code's projects
	// dir is scanned whole; the Claude Desktop sessions root is filtered to its
	// `.claude/projects` subtree (see PROJECTS_SUBPATH).
	const roots: { dir: string; source: UsageSource; onlyProjects: boolean }[] = []
	if (cfg.projectsDir) {
		roots.push({ dir: cfg.projectsDir, onlyProjects: false, source: 'cli' })
	}
	if (cfg.desktopDir) {
		roots.push({ dir: cfg.desktopDir, onlyProjects: true, source: 'desktop' })
	}
	for (const dir of cfg.piDirs) {
		roots.push({ dir, onlyProjects: false, source: 'pi' })
	}
	if (cfg.agentDir) {
		roots.push({ dir: cfg.agentDir, onlyProjects: false, source: 'agent' })
	}
	const files: { fp: string; source: UsageSource }[] = []
	for (const root of roots) {
		for (const fp of listJsonlFiles(root.dir, dirCache)) {
			if (root.onlyProjects && !fp.includes(PROJECTS_SUBPATH)) {
				continue
			}
			files.push({ fp, source: root.source })
		}
	}

	const jcodeSessions = await listJcodeSessionsWithAccount(cfg, tokenOwners)

	// Each source yields its new records and how to commit having sent them, so both
	// share one upload path: offsets for appended JSONL, a watermark for jcode and pj.
	const reads = [
		...files.map(({ fp, source }) => ({ fp, read: () => tailPending(fp, source, state.files) })),
		...jcodeSessions.map(({ accountExtId, fp, source }) => ({
			fp,
			read: () => jcodePending(fp, source, accountExtId, state.jcode),
		})),
	]

	const result: CycleResult = {
		accepted: 0,
		dropped: 0,
		duplicates: 0,
		failed: false,
		files: reads.length,
		sent: 0,
	}

	// Defensive: a bad batchSize must never stall the chunk loop.
	const step = cfg.batchSize > 0 ? Math.floor(cfg.batchSize) : 100
	let advanced = false
	// A server that is down or unreachable fails every file for the same reason,
	// so the cycle reports one count instead of a screenful of identical lines.
	let transientFiles = 0

	for (const { fp, read } of reads) {
		let pending
		try {
			pending = read()
		} catch (error) {
			// One unreadable/oversized file must not abort the whole cycle.
			log('warn', `skipped ${tilde(fp)} · ${(error as Error).message}`)
			continue
		}
		if (!pending) {
			continue
		}

		if (pending.segments.length === 0) {
			// Consumed only non-usage lines — safe to advance immediately.
			pending.commit()
			advanced = true
			continue
		}

		// sendChunk absorbs "invalid" by bisecting, so only auth/plan/transient escape.
		let outcome: 'ok' | UploadFailure = 'ok'
		for (const chunk of chunks(pending.segments, step)) {
			outcome = await sendChunk(chunk.records, chunk.accountExtId, cfg, result, log)
			if (outcome !== 'ok') {
				break
			}
		}

		if (outcome === 'ok') {
			pending.commit()
			advanced = true
		} else if (outcome === 'auth') {
			// Token revoked/expired. The data is valid and must NOT be skipped — keep
			// the offset so it uploads once a fresh token is configured. Retrying the
			// remaining files would 401 identically, so stop this cycle and surface.
			log(
				'warn',
				'auth rejected · device token invalid or revoked · re-run `usagefleet login --token-stdin` with a fresh token',
			)
			result.failed = true
			break
		} else if (outcome === 'plan') {
			// The device sits outside the account's device limit (402). Every other
			// file gets the same answer, so stop and say what unblocks it once.
			log('warn', planWall())
			result.failed = true
			break
		} else if (outcome === 'invalid') {
			// The whole batch was rejected, not individual records (see sendChunk).
			// Keep the offset: this needs a collector or server fix, not a purge.
			log(
				'warn',
				`batch rejected for ${tilde(fp)} · offset kept · check this collector version and OS are supported by the server`,
			)
			result.failed = true
		} else {
			// transient (5xx, network, timeout): keep the offset and retry next cycle,
			// but DO NOT break — later files must still get a turn.
			transientFiles += 1
			result.failed = true
		}
	}

	if (transientFiles > 0) {
		log('warn', `upload failed for ${transientFiles} file${transientFiles === 1 ? '' : 's'} · retrying next cycle`)
	}

	// One durable write per cycle rather than one per file: the store is fsynced
	// on every save, and a crash mid-cycle only costs a re-upload the server
	// dedups. Only our own section is replaced, so a token written by a
	// concurrent `usagefleet login` survives.
	// Leave inactive offsets intact without statting private project paths.
	const pruned = pruneMissingFiles(state, files, cfg.only === 'agent' ? cfg.agentDir : undefined)
	const prunedJcode =
		cfg.only !== 'agent' &&
		pruneGoneSessions(
			state.jcode,
			jcodeSessions.map(s => s.fp),
		)
	if (pruned || prunedJcode || advanced) {
		updateStore(cfg.storePath, store => {
			store.state.files = state.files
			store.state.jcode = state.jcode
			store.state.updatedAt = new Date().toISOString()
		})
	}

	await reportAgentStatus(cfg, result, heartbeat)
	return result
}

// The proxy books agent requests itself. A machine using only the proxy
// can go forever without a batch carrying its device details.
async function reportAgentStatus(cfg: Config, result: CycleResult, heartbeat?: { nextAt: number }) {
	if (!cfg.agentDir || result.failed || (heartbeat && Date.now() < heartbeat.nextAt)) {
		return
	}
	if (cfg.only !== 'agent' && !existsSync(cfg.agentDir)) {
		return
	}
	if (heartbeat) {
		heartbeat.nextAt = Date.now() + 5 * 60_000
	}
	// A batch routed to a different fleet does not refresh the default device.
	if (result.sent === 0 || Object.values(cfg.accountTokens).some(token => token !== cfg.token)) {
		await uploadBatch({ ...deviceStatus(), records: [] }, cfg)
	}
}

function deviceStatus() {
	return {
		collectorVersion: RELEASE_VERSION,
		hostname: hostname(),
		os: detectOs(),
		sentAt: new Date().toISOString(),
	}
}

/**
 * Upload one chunk and tally it. A 400/422 means the server parsed the request
 * and rejected the records themselves, so the chunk is split and the halves are
 * retried: one malformed line then costs one record instead of the whole batch.
 * Bisection adds ~log2(n) requests and only on the rare malformed line.
 * Every other failure is handed back untouched so the caller keeps the offset.
 *
 * A 400 can also mean the server rejected the *envelope* — an `os` or
 * `collectorVersion` outside its schema — in which case every record fails and
 * bisecting would drop the entire batch for a bug that an upgrade fixes. So the
 * split stops after MAX_DROPPED_PER_CHUNK drops and the rest is handed back as
 * `invalid`, which keeps the offset. Real malformed lines are rare and isolated;
 * anything that survives that many splits is not record-shaped.
 */
const MAX_DROPPED_PER_CHUNK = 2

async function sendChunk(
	records: UsageRecord[],
	accountExtId: string | undefined,
	cfg: Config,
	result: CycleResult,
	log: Log,
	dropCeiling = result.dropped + MAX_DROPPED_PER_CHUNK,
): Promise<'ok' | UploadFailure> {
	const res = await uploadBatch(
		{
			accountExtId: accountExtId ?? (cfg.only === 'agent' ? undefined : detectClaudeAccount()?.extId),
			...deviceStatus(),
			records,
		},
		cfg,
	)
	if (res.ok) {
		result.sent += records.length
		result.accepted += res.accepted ?? 0
		result.duplicates += res.duplicates ?? 0
		return 'ok'
	}
	if (res.fatal !== 'invalid') {
		return res.fatal
	}

	const single = records[0]
	if (records.length === 1 && single) {
		if (result.dropped >= dropCeiling) {
			// Give up on the record theory. The caller keeps the offset, so the
			// records counted on the way down are retried, not lost — untally them
			// rather than report a loss that did not happen.
			log('warn', 'every split was rejected · the batch is bad, not its records · nothing skipped')
			result.dropped = dropCeiling - MAX_DROPPED_PER_CHUNK
			return 'invalid'
		}
		// The id comes from a log file any local program can write: printed bare, it could redraw the terminal.
		log('warn', `record ${JSON.stringify(single.uuid.slice(0, 80))} rejected as malformed · skipped`)
		result.dropped += 1
		result.failed = true
		return 'ok'
	}

	const mid = Math.ceil(records.length / 2)
	const head = await sendChunk(records.slice(0, mid), accountExtId, cfg, result, log, dropCeiling)
	return head === 'ok' ? sendChunk(records.slice(mid), accountExtId, cfg, result, log, dropCeiling) : head
}

/** Upload-sized slices of each segment; a chunk never spans two accounts. */
function chunks(segments: AccountSegment[], step: number): AccountSegment[] {
	const out: AccountSegment[] = []
	for (const { accountExtId, records } of segments) {
		for (let i = 0; i < records.length; i += step) {
			out.push({ accountExtId, records: records.slice(i, i + step) })
		}
	}
	return out
}

/** New records from one source, and how to record having uploaded them. */
interface PendingUpload {
	segments: AccountSegment[]
	commit: () => void
}

function tailPending(fp: string, source: UsageSource, files: Record<string, FileState>): PendingUpload | null {
	const tail = tailFile(fp, files[fp], source)
	if (!tail || tail.consumedBytes === 0) {
		return null
	}
	return {
		commit: () => {
			files[fp] = tail.nextState
		},
		segments: tail.segments,
	}
}

function jcodePending(
	fp: string,
	source: JcodeSource,
	accountExtId: string | undefined,
	sessions: Record<string, JcodeSessionState>,
): PendingUpload | null {
	const session = readJcodeSession(fp, source, sessions[fp])
	if (!session) {
		return null
	}
	return {
		commit: () => {
			sessions[fp] = session.nextState
		},
		segments: session.records.length > 0 ? [{ accountExtId, records: session.records }] : [],
	}
}

async function listJcodeSessionsWithAccount(
	cfg: Config,
	tokenOwners: Map<string, string>,
): Promise<{ fp: string; source: JcodeSource; accountExtId: string | undefined }[]> {
	const roots: { dir: string | null; source: JcodeSource }[] = [
		{ dir: cfg.jcodeDir, source: 'jcode' },
		{ dir: cfg.pjDir, source: 'pj' },
	]
	const out: { fp: string; source: JcodeSource; accountExtId: string | undefined }[] = []
	for (const { dir, source } of roots) {
		const sessions = dir ? listJcodeSessions(dir) : []
		if (!dir || sessions.length === 0) {
			continue
		}
		const accountExtId = await jcodeAccount(dir, tokenOwners)
		for (const fp of sessions) {
			out.push({ accountExtId, fp, source })
		}
	}
	return out
}

/** The Anthropic account jcode (or pj) is signed into: the owner of the active login in
 *  the `auth.json` beside its sessions dir. Undefined (the batch then books on the
 *  Claude Code account) when that file or the profile lookup fails. Owners are cached per
 *  access token, so the profile call repeats only when jcode refreshes or switches logins.
 *  shortcut: books a turn on the login active at upload time, so a switch between a turn
 *  and its upload (or a backfill) books it on the new login; stamp the login per turn in
 *  jcode if that matters. */
async function jcodeAccount(sessionsDir: string, owners: Map<string, string>): Promise<string | undefined> {
	const token = activeJcodeToken(join(dirname(sessionsDir), 'auth.json'))
	if (!token) {
		return undefined
	}
	const cached = owners.get(token)
	if (cached) {
		return cached
	}
	const owner = (await tokenAccount(token))?.extId
	if (!owner) {
		return undefined
	}
	owners.set(token, owner)
	return owner
}

/** Drop the progress of jcode sessions no longer on disk; returns whether anything went. */
function pruneGoneSessions(sessions: Record<string, JcodeSessionState>, listed: string[]): boolean {
	const kept = new Set(listed)
	let removed = false
	for (const fp of Object.keys(sessions)) {
		if (!kept.has(fp)) {
			// oxlint-disable-next-line typescript/no-dynamic-delete -- state.jcode is a JSON blob keyed by path
			delete sessions[fp]
			removed = true
		}
	}
	return removed
}

/**
 * Drop offsets for logs that no longer exist on disk, so a long-lived install
 * does not grow its state file by one entry per Claude session forever. Only
 * paths absent from this cycle's scan are stat'd, and only a real ENOENT prunes
 * — a root that is merely unconfigured right now keeps its offsets. A path that
 * still exists goes too when its inode is one this scan reached under another
 * path: a root now read through a symlink (~/.pi -> .dotfiles/.pi).
 * Returns whether anything was removed.
 */
function pruneMissingFiles(
	state: { files: Record<string, FileState> },
	scanned: { fp: string }[],
	activeDir?: string | null,
): boolean {
	const seen = new Set(scanned.map(f => f.fp))
	const seenInodes = new Set(scanned.map(f => state.files[f.fp]?.inode))
	let removed = false
	for (const [fp, file] of Object.entries(state.files)) {
		if (activeDir !== undefined && dirname(fp) !== activeDir) {
			continue
		}
		if (seen.has(fp) || (existsSync(fp) && !seenInodes.has(file.inode))) {
			continue
		}
		// oxlint-disable-next-line typescript/no-dynamic-delete -- state.files is a JSON blob keyed by path
		delete state.files[fp]
		removed = true
	}
	return removed
}

/** The one thing that unblocks a device parked outside the account's device limit.
 *  Shared by both upload legs so the wording cannot drift between them. */
function planWall(): string {
	return `device outside the account's device limit · revoke one at ${endpoint()}/fleet · nothing is lost, uploads resume once it fits`
}

/** Report the Claude Code login's limits, then those of every other account jcode, pj, pi or the agent CLI is signed in to. */
export async function reportLimitsOnce(
	cfg: Config,
	log: Log = () => {
		/* empty */
	},
): Promise<LimitsReport | null> {
	const others = await otherLogins(cfg)
	if (cfg.only === 'agent') {
		return reportOtherLogins(cfg, others, undefined, log)
	}
	const logins: Logins = {}
	for (const { account, harness } of others) {
		if (harness) {
			logins[harness] = account.extId
		}
	}
	updateStore(cfg.storePath, store => {
		store.logins = logins
	})
	const report = await reportClaudeCodeLimits(cfg, others.length > 0, log)
	await reportOtherLogins(cfg, others, report?.account?.extId, log)
	return report
}

/**
 * jcode, pj, pi and the agent CLI keep their own Anthropic logins, so the account they use
 * can differ from Claude Code's; with no reading of its own that account's limits go
 * stale on the server and its group stops blocking.
 */
async function reportOtherLogins(
	cfg: Config,
	logins: OtherLogin[],
	reportedExtId: string | undefined,
	log: Log,
): Promise<LimitsReport | null> {
	let first: LimitsReport | null = null
	const reported = new Set(reportedExtId ? [reportedExtId] : [])
	for (const { account, label, token } of logins) {
		if (reported.has(account.extId)) {
			continue
		}
		reported.add(account.extId)
		let report: LimitsReport
		try {
			report = await fetchLimits({ source: 'sub', token })
		} catch (error) {
			log('warn', `limits fetch failed for the ${label} login · ${(error as Error).message}`)
			continue
		}
		first ??= { ...report, account }
		const outcome = await postLimits({ ...report, account }, cfg)
		if (outcome !== 'ok') {
			log('warn', `limits upload failed for the ${label} login · ${outcome}`)
		}
	}
	return first
}

interface OtherLogin {
	account: ClaudeAccount
	/** Whose prompt guard asks about this account; none for the agent CLI, whose plugin knows its own. */
	harness?: Exclude<Harness, 'claude'>
	label: string
	token: string
}

// Never refreshed here: rotating a refresh token would sign jcode, pj, pi or the agent out.
async function otherLogins(cfg: Config): Promise<OtherLogin[]> {
	const logins: OtherLogin[] = []
	for (const [harness, sessionsDir] of [
		['jcode', cfg.jcodeDir],
		['pj', cfg.pjDir],
	] as const) {
		if (!sessionsDir) {
			continue
		}
		const token = activeJcodeToken(join(dirname(sessionsDir), 'auth.json'))
		const account = token ? await tokenAccount(token) : null
		if (token && account) {
			logins.push({ account, harness, label: tilde(dirname(sessionsDir)), token })
		}
	}
	for (const piDir of new Set(cfg.piDirs.map(dir => dirname(dir)))) {
		const token = piClaudeToken(join(piDir, 'auth.json'))
		const account = token ? await tokenAccount(token) : null
		if (token && account) {
			logins.push({ account, harness: 'pi', label: tilde(piDir), token })
		}
	}
	if (cfg.agentDir) {
		const accountsPath = join(dirname(cfg.agentDir), 'accounts.json')
		for (const { extId, name, token } of agentClaudeLogins(accountsPath)) {
			// accounts.json has no email; the profile adds it when it agrees on the account.
			const profile = await tokenAccount(token)
			const account = profile?.extId === extId ? profile : { email: null, extId, org: null }
			logins.push({ account, label: `${tilde(dirname(cfg.agentDir))} ${name}`, token })
		}
	}
	return logins
}

/**
 * Auto-detect the local Claude login, read the real 5h/weekly utilization
 * (oauth/usage for subscription logins, rate-limit headers for API keys), and
 * report it to the server. Best-effort — returns null (and logs) when no login
 * is found or the request fails.
 */
async function reportClaudeCodeLimits(cfg: Config, hasOtherLogin: boolean, log: Log): Promise<LimitsReport | null> {
	const creds = await detectClaudeCreds()
	if (!creds) {
		// A machine running only jcode, pj, pi or the agent has no Claude Code login to fix.
		if (hasOtherLogin) {
			return null
		}
		if (process.platform === 'darwin' && macKeychainDenied()) {
			// "Works by hand, broken as a service" signature: a launchd agent can be
			// denied the login-Keychain read. Make it diagnosable instead of silent.
			log(
				'warn',
				"limits skipped · keychain read for 'Claude Code-credentials' denied, typical under a launchd agent · " +
					'grant /usr/bin/security access to the item, or set ANTHROPIC_API_KEY for the service',
			)
		} else {
			log(
				'warn',
				'no usable claude login · missing, or expired with a failed refresh · ' +
					'sign in with `claude` or set ANTHROPIC_API_KEY',
			)
		}
		return null
	}
	let report: LimitsReport
	try {
		report = await fetchLimits(creds)
	} catch (error) {
		log('warn', `limits fetch failed · ${(error as Error).message}`)
		return null
	}
	// Same vocabulary as the usage leg: a rejection the operator can act on has to
	// say which one it is, since this runs every cycle and an anonymous failure
	// would repeat forever without ever naming the fix.
	// Tag the reading with the Claude account it came from, so a fleet split over
	// two subscriptions gets two independent budgets instead of one row both
	// machines overwrite. Subscription logins only — an API key has no account.
	const account = report.source === 'sub' ? detectClaudeAccount() : null
	// Mid-/login the token and ~/.claude.json name two accounts; see docs/collector.md.
	// ponytail: one profile call per limits cycle, cache it per token if Anthropic starts 429ing.
	const owner = account ? ((await tokenAccount(creds.token))?.extId ?? null) : null
	if (account && owner !== null && owner !== account.extId) {
		log('warn', 'limits skipped · claude login is mid-switch between accounts · retrying next cycle')
		return null
	}
	const outcome = await postLimits({ ...report, account }, cfg)
	if (outcome === 'plan') {
		log('warn', planWall())
	} else if (outcome === 'auth') {
		log('warn', 'limits rejected · device token invalid or revoked · re-run `usagefleet login --token-stdin`')
	} else if (outcome === 'invalid') {
		log('warn', 'limits rejected as malformed · this is a bug, please report it')
	} else if (outcome !== 'ok') {
		log('warn', 'limits upload failed · retrying next cycle')
	}
	// Cache the reading so `status` can show current usage without spending
	// another billable API call. An unchanged reading refreshes its timestamp only
	// every LIMITS_CACHE_REFRESH_MS: each save rewrites the whole store.
	updateStore(cfg.storePath, store => {
		const cached = store.limits
		const unchanged =
			cached?.fiveHourPct === report.fiveHourPct &&
			cached.sevenDayPct === report.sevenDayPct &&
			cached.source === report.source
		if (unchanged && Date.now() - Date.parse(cached.at) < LIMITS_CACHE_REFRESH_MS) {
			return
		}
		store.limits = {
			at: new Date().toISOString(),
			fiveHourPct: report.fiveHourPct,
			sevenDayPct: report.sevenDayPct,
			source: report.source,
		}
	})
	// Local desktop notification on freshly-crossed thresholds, judged on the
	// device's group slice because that is the budget it is held to. Only a device
	// without a group falls back to the account reading. No answer from the server
	// means no notification rather than one on the wrong number.
	const groupLimits = await fetchGroupLimits(cfg, account?.extId)
	if (groupLimits) {
		maybeNotify(
			groupLimits.group === null
				? report
				: { ...report, fiveHourPct: groupLimits.sessionPct, sevenDayPct: groupLimits.weeklyPct },
			// The device's mode from the Devices page rides along on the same answer.
			loadNotifyConfig(undefined, undefined, groupLimits.notifyMode),
			log,
		)
	}
	return { ...report, account }
}
