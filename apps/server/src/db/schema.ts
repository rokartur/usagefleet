import type { NotifyMode } from '@usagefleet/shared/notify-modes'
import type { Calibration } from '@usagefleet/shared/usage/calibration'
import type { PoolProvider } from '@usagefleet/shared/usage/pool'
import type { FrozenGroupSplit } from '@usagefleet/shared/usage/window'
import { relations } from 'drizzle-orm'
import {
	pgTable,
	pgEnum,
	text,
	timestamp,
	integer,
	bigint,
	boolean,
	index,
	jsonb,
	primaryKey,
	real,
	unique,
	uniqueIndex,
} from 'drizzle-orm/pg-core'
import type { ApiKeySpend } from '../lib/anthropic-admin'
import { user } from './auth-schema'

// Re-export the better-auth-owned tables (user/session/account/verification).
export * from './auth-schema'

export const osEnum = pgEnum('os', ['mac', 'linux', 'windows'])
export const planEnum = pgEnum('plan', ['pro', 'max5', 'max20', 'custom'])

// A named bucket of devices; usage is reported per group.
export const groups = pgTable(
	'groups',
	{
		id: text('id').primaryKey(),
		ownerId: text('owner_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		name: text('name').notNull(),
		color: text('color').notNull().default('#6366f1'),
		// When on, this group's devices refuse new prompts once the group has eaten
		// its budget slice (its weighted share of the account limit) for that window.
		// Enforced by `usagefleet guard` via GET /api/v1/limits; owners toggle them
		// per group in the group dialog.
		blockOnSessionLimit: boolean('block_on_session_limit').notNull().default(false),
		blockOnWeeklyLimit: boolean('block_on_weekly_limit').notNull().default(false),
		// Shown on the dashboard but claims no slice: the other groups split the
		// account without it, and its own percentage reads against the whole account.
		watchOnly: boolean('watch_only').notNull().default(false),
		// The group's slice is sliceWeight / the sum over slice-holding groups on the
		// account: 2, 1, 1 gives a half and two quarters.
		sliceWeight: integer('slice_weight').notNull().default(1),
		createdAt: timestamp('created_at').defaultNow().notNull(),
	},
	t => [index('groups_owner_idx').on(t.ownerId)],
)

// One Anthropic account a user's fleet draws on. A user with two Claude
// subscriptions has two rows, each with its own rate-limit percentages and its
// own group split: the percentages Anthropic reports are per account, so
// keeping one set per user let two logged-in machines overwrite each other.
// Rows are created by the collector's limits post or by a pool connect (lib/pool-oauth.ts).
// Despite the name a row may be a ChatGPT (Codex) or xAI (Grok) subscription in the pool: see `provider`.
export const claudeAccounts = pgTable(
	'claude_account',
	{
		id: text('id').primaryKey(),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		// `oauthAccount.accountUuid` from the device's Claude Code login. NULL is the
		// fallback bucket for devices whose account we can't identify (API-key
		// logins, collectors older than multi-account) — one per user, hence
		// NULLS NOT DISTINCT on the unique index.
		extId: text('ext_id'),
		// 'claude', 'codex' (a ChatGPT subscription) or 'grok' (xAI). Only the pool creates the latter two.
		provider: text('provider').$type<PoolProvider>().notNull().default('claude'),
		email: text('email'),
		orgName: text('org_name'),
		// Latest REAL utilization reported by a collector on this account
		// ('sub' = subscription OAuth, 'api' = API key). Real, not integer: the
		// group split multiplies these by the group count, so whole-point
		// quantization would amplify on the dashboard.
		limitSource: text('limit_source'),
		fiveHourPct: real('five_hour_pct'),
		sevenDayPct: real('seven_day_pct'),
		fiveHourResetsAt: timestamp('five_hour_resets_at', { withTimezone: true }),
		sevenDayResetsAt: timestamp('seven_day_resets_at', { withTimezone: true }),
		// Per-model limits (e.g. the Fable/Opus weekly cap), from oauth/usage's
		// `limits[]` on subscriptions or the per-model rate-limit headers on API
		// keys. Small array and the set of models is dynamic, so jsonb instead of
		// dedicated columns.
		modelLimits: jsonb('model_limits').$type<StoredModelLimit[]>(),
		// What this account's own recorded rises say about how Anthropic weighs its
		// usage — refitted periodically from limit_change_point, and only stored
		// when it beat API list prices on data it was not fitted to. NULL means the
		// list prices stand, which is also the state of every account until it has
		// enough history. Derived, so it is safe to drop and recompute.
		calibration: jsonb('calibration').$type<Calibration>(),
		// Anthropic's split of the weekly window by surface (Claude Code, Chats, ...),
		// from oauth/usage's `seven_day_breakdown`. Says what the outside-the-fleet share was.
		weeklySurfaces: jsonb('weekly_surfaces').$type<{ key: string; label: string; pct: number }[]>(),
		limitsReportedAt: timestamp('limits_reported_at', { withTimezone: true }),
		// OAuth tokens of an account in the pool, as JSON sealed with BETTER_AUTH_SECRET. NULL: not in the pool.
		oauthSealed: text('oauth_sealed'),
		// Set when the user removes the account from the dashboard (e.g. its subscription ended).
		// Only hides it while no live device is on it; history stays.
		hiddenAt: timestamp('hidden_at', { withTimezone: true }),
		createdAt: timestamp('created_at').defaultNow().notNull(),
		updatedAt: timestamp('updated_at').defaultNow().notNull(),
	},
	t => [unique('claude_account_user_ext_uq').on(t.userId, t.extId).nullsNotDistinct()],
)

// A desktop install of the collector. Authenticates to the ingest API with a
// long-lived bearer token; only the SHA-256 hash is stored.
export const devices = pgTable(
	'devices',
	{
		// Which Anthropic account this machine is logged into, stamped from its
		// limits posts. NULL until the first one lands. Decides where the machine's
		// group takes a slice and which headline its guard reads; usage itself keeps
		// the account stamped on each event, so switching accounts moves no history.
		// Per-device kill switch for `usagefleet guard`: when false this machine is
		// never refused a prompt, even when its group's blocking switches are on.
		blockingEnabled: boolean('blocking_enabled').notNull().default(true),
		claudeAccountId: text('claude_account_id').references(() => claudeAccounts.id, {
			onDelete: 'set null',
		}),
		// Start of the window the offset below is the minimum over. Re-armed once it
		// ages out, so a clock that keeps drifting is tracked rather than pinned to
		// its first good reading.
		clockOffsetAt: timestamp('clock_offset_at', { withTimezone: true }),
		// How far this machine's clock sits behind ours, in ms, positive when behind.
		// NULL until an upload carries a usable `sentAt`. See lib/usage/clock.ts:
		// event timestamps come off this clock and limit change points off ours, so
		// delta attribution needs the two on one timeline.
		clockOffsetMs: integer('clock_offset_ms'),
		collectorVersion: text('collector_version'),
		// createdAt / lastSeenAt are tz-naive and compared against absolute instants
		// at ingest (usage.ts drops records older than createdAt) — correct while
		// Node and Postgres both run UTC, which the Docker images do by default.
		// New timestamp columns should use `withTimezone: true` instead.
		createdAt: timestamp('created_at').defaultNow().notNull(),
		groupId: text('group_id').references(() => groups.id, {
			onDelete: 'set null',
		}),
		hostname: text('hostname'),
		id: text('id').primaryKey(),
		lastSeenAt: timestamp('last_seen_at'),
		name: text('name').notNull(),
		// How loud this machine's desktop alerts are. The collector reads it from
		// GET /api/v1/limits unless the machine pins its own mode locally.
		notifyMode: text('notify_mode').$type<NotifyMode>().notNull().default('standard'),
		os: osEnum('os'),
		revoked: boolean('revoked').notNull().default(false),
		tokenHash: text('token_hash').notNull().unique(),
		tokenPrefix: text('token_prefix').notNull(),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
	},
	t => [
		index('devices_user_idx').on(t.userId),
		index('devices_group_idx').on(t.groupId),
		index('devices_claude_account_idx').on(t.claudeAccountId),
	],
)

// Every Anthropic account a device reports limits for: Claude Code's login and
// the ones pi, jcode or the agent CLI on the same machine sign into. The device
// holds its group's slot on each account it reported in its latest round
// (deviceAccountIds in lib/data.ts), where `devices.claude_account_id` names one.
export const deviceAccounts = pgTable(
	'device_account',
	{
		deviceId: text('device_id')
			.notNull()
			.references(() => devices.id, { onDelete: 'cascade' }),
		claudeAccountId: text('claude_account_id')
			.notNull()
			.references(() => claudeAccounts.id, { onDelete: 'cascade' }),
		seenAt: timestamp('seen_at', { withTimezone: true }).notNull(),
	},
	t => [primaryKey({ columns: [t.deviceId, t.claudeAccountId] })],
)

// One raw JSONL assistant-message segment, deduped server-side on `uuid`.
// Aggregation folds rows by (messageId, requestId) — see lib/usage/fold.ts.
export const usageEvents = pgTable(
	'usage_event',
	{
		id: text('id').primaryKey(),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		deviceId: text('device_id')
			.notNull()
			.references(() => devices.id, { onDelete: 'cascade' }),
		// The Anthropic account that metered this row: the one the collector saw in
		// ~/.claude.json when it sent it, else the device's at ingest. NULL only for
		// devices that never identified an account (absorbed like them, see inAccount).
		claudeAccountId: text('claude_account_id').references(() => claudeAccounts.id, {
			onDelete: 'set null',
		}),
		// The device's group at ingest, so moving a machine moves only its later usage.
		// NULL (group deleted, or older than migration 0038): reads take the device's current group.
		groupId: text('group_id').references(() => groups.id, { onDelete: 'set null' }),
		uuid: text('uuid').notNull(),
		messageId: text('message_id'),
		requestId: text('request_id'),
		model: text('model'),
		sessionId: text('session_id'),
		ts: timestamp('ts', { withTimezone: true }).notNull(),
		inputTokens: integer('input_tokens').notNull().default(0),
		outputTokens: integer('output_tokens').notNull().default(0),
		cacheCreationTokens: integer('cache_creation_tokens').notNull().default(0),
		// Per-TTL split of cacheCreationTokens: 5m writes cost 1.25× input, 1h
		// writes 2×, and the cost-weighted group split cares. NULL means the
		// collector (or the log line) predates the breakdown. Pricing reads only the
		// 1h part and prices the rest of cacheCreationTokens at 5m. Distinct from a real 0.
		cacheCreation5mTokens: integer('cache_creation_5m_tokens'),
		cacheCreation1hTokens: integer('cache_creation_1h_tokens'),
		cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
		serviceTier: text('service_tier'),
		cwd: text('cwd'),
		gitBranch: text('git_branch'),
		claudeVersion: text('claude_version'),
		// Which app produced the row: 'cli' = Claude Code, 'desktop' = Claude Desktop
		// agent-mode sessions, 'pi', 'jcode', 'pj', 'agent'. Legacy rows default to 'cli'.
		source: text('source').notNull().default('cli'),
		createdAt: timestamp('created_at').defaultNow().notNull(),
	},
	t => [
		// Dedup is scoped per-user so one account can never suppress/poison another
		// account's rows by reusing a uuid.
		uniqueIndex('usage_event_user_uuid_uq').on(t.userId, t.uuid),
		index('usage_event_user_ts_idx').on(t.userId, t.ts),
		index('usage_event_device_ts_idx').on(t.deviceId, t.ts),
	],
)

/** One collector-reported per-model limit, stored verbatim in jsonb. */
export interface StoredModelLimit {
	/** Model family key from the rate-limit header, e.g. "fable" / "opus". */
	model: string
	/** Window key from the header, e.g. "5h" / "7d". */
	window: string
	pct: number | null
	/** ISO timestamp, or null when the reset header was absent. */
	resetsAt: string | null
}

// Per-user dashboard configuration. `weekResetWeekday`/`weekResetHourUtc` are
// live. `cacheWriteTtl` is not: collectors report the cache-write TTL per row now,
// so nothing reads it. The `limit_*`/`*_pct`/`model_limits` columns
// are not: limits moved to `claude_account` when one user gained the ability to
// hold several Anthropic subscriptions. `plan`, `sessionLimitTokens` and
// `weeklyLimitTokens` are not either: they backed a local estimate of Anthropic's
// opaque limits, which the collector's reported percentages replaced. Nothing
// reads or writes them, and no UI edits them. Left in place because dropping
// columns is a one-way migration, not because they mean anything.
export const userSettings = pgTable('user_settings', {
	userId: text('user_id')
		.primaryKey()
		.references(() => user.id, { onDelete: 'cascade' }),
	plan: planEnum('plan').notNull().default('max5'),
	sessionLimitTokens: bigint('session_limit_tokens', { mode: 'number' }).notNull().default(88_000),
	weeklyLimitTokens: bigint('weekly_limit_tokens', { mode: 'number' }).notNull().default(2_200_000),
	weekResetWeekday: integer('week_reset_weekday').notNull().default(1), // 0=Sun
	weekResetHourUtc: integer('week_reset_hour_utc').notNull().default(0),
	// How many active devices, and as many groups, this account may hold; null is
	// no limit. Only ever set from the admin panel, never from Settings, so it
	// can't be self-granted (lib/device-limit.ts).
	deviceLimit: integer('device_limit'),
	// Admin-only: every non-watch-only group blocks on both windows on an equal
	// slice and no device opts out, whatever is stored (enforceGroup, guardSwitches).
	enforcedBlocking: boolean('enforced_blocking').notNull().default(false),
	// Admin-only: this user may connect Claude accounts and serve them to their devices
	// through POST /api/v1/pool/v1/messages.
	poolEnabled: boolean('pool_enabled').notNull().default(false),
	cacheWriteTtl: text('cache_write_ttl').notNull().default('5m'),
	// Deprecated (manual sessionKey flow, replaced by collector-reported limits).
	// Kept as nullable no-op columns to avoid a destructive migration.
	claudeSessionKey: text('claude_session_key'),
	claudeOrgId: text('claude_org_id'),
	// Deprecated: moved to `claude_account` (one set of percentages per Anthropic
	// account). Migration 0017 copied the last values across. Nothing reads these.
	limitSource: text('limit_source'), // 'sub' | 'api'
	fiveHourPct: integer('five_hour_pct'),
	sevenDayPct: integer('seven_day_pct'),
	fiveHourResetsAt: timestamp('five_hour_resets_at', { withTimezone: true }),
	sevenDayResetsAt: timestamp('seven_day_resets_at', { withTimezone: true }),
	modelLimits: jsonb('model_limits').$type<StoredModelLimit[]>(),
	limitsReportedAt: timestamp('limits_reported_at', { withTimezone: true }),
	updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

/** Which limit window a sample belongs to, keyed like the rate-limit header. */
export type LimitWindow = '5h' | '7d'

/** A change point's window. Account-wide series use {@link LimitWindow}, but a
 *  per-model cap carries whatever key Anthropic sent (`/^\d{1,3}[hdwm]$/`), so
 *  this stays open — the union keeps the two known keys in autocomplete. */
export type PointWindow = LimitWindow | (string & Record<never, never>)

// Peak utilization Claude reported for ONE limit window, accumulated from the
// collector's /api/v1/limits posts (one row per window, kept at its maximum).
// Claude only reports the window that is currently open, so once a window
// closes this is the only record of how full it actually got — the past-windows
// card reads it instead of guessing a token limit. Keyed per Anthropic account:
// two subscriptions fill their windows independently.
export const limitSamples = pgTable(
	'limit_sample',
	{
		claudeAccountId: text('claude_account_id')
			.notNull()
			.references(() => claudeAccounts.id, { onDelete: 'cascade' }),
		peakPct: real('peak_pct').notNull(),
		/** Set once the reset push for this window went out (lib/reset-push.ts), so it goes out once. */
		resetNotifiedAt: timestamp('reset_notified_at', { withTimezone: true }),
		/** Per-group split written once the window closed (freezeClosedWindows); null
		 *  for the open window and for windows closed before anyone could freeze them. */
		split: jsonb('split').$type<FrozenGroupSplit[]>(),
		updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		window: text('window').$type<LimitWindow>().notNull(),
		/** Window start = the reported reset instant minus the window's length. */
		windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
	},
	t => [
		primaryKey({ columns: [t.claudeAccountId, t.window, t.windowStart] }),
		index('limit_sample_account_start_idx').on(t.claudeAccountId, t.windowStart),
	],
)

// Every reading that moved a window's official percentage, one row per change.
// The timestamps let the group split attribute each *rise* to the groups active
// when it happened (delta attribution in splitByShare) instead of smearing the
// whole percentage over the window by cost. Appended by the collector's limits
// post only when the pct actually moved; rows older than the longest window are
// pruned on write. Per Anthropic account, like everything limit-shaped.
export const limitChangePoints = pgTable(
	'limit_change_point',
	{
		at: timestamp('at', { withTimezone: true }).notNull(),
		claudeAccountId: text('claude_account_id')
			.notNull()
			.references(() => claudeAccounts.id, { onDelete: 'cascade' }),
		// '' is the account-wide series; anything else is one model family's own cap
		// (StoredModelLimit.model). Both live here so a per-model row reuses the same
		// append + prune path, but every read has to filter: mixing the two series
		// would attribute a model's rises to the account headline. '' can only ever
		// mean account-wide because the ingest schema makes a model name start with an
		// alphanumeric — keep that bound if the regex is ever loosened.
		model: text('model').notNull().default(''),
		pct: real('pct').notNull(),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
		window: text('window').$type<PointWindow>().notNull(),
	},
	t => [primaryKey({ columns: [t.claudeAccountId, t.window, t.model, t.at] })],
)

// One browser's Web Push subscription. The endpoint is the browser's own URL at its push
// service, so it is the key: the same browser signing in as someone else moves the row.
export const pushSubscriptions = pgTable(
	'push_subscription',
	{
		auth: text('auth').notNull(),
		createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
		endpoint: text('endpoint').primaryKey(),
		// The locale the browser subscribed in; the push text is rendered in it.
		locale: text('locale').notNull(),
		p256dh: text('p256dh').notNull(),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
	},
	t => [index('push_subscription_user_idx').on(t.userId)],
)

// A project merged by hand: every path listed under one name reads as a single
// row in the projects table. Display only, usage_event keeps the raw cwd.
export const projectMerges = pgTable(
	'project_merge',
	{
		name: text('name').notNull(),
		// The cwd as reported; '' is usage logged without one.
		path: text('path').notNull(),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' }),
	},
	t => [primaryKey({ columns: [t.userId, t.path] })],
)

// The user's Anthropic Console Admin API key, read only to fetch API-key spend.
// The key administers the whole Console org, so only ciphertext is stored, sealed with BETTER_AUTH_SECRET.
export const anthropicAdminKeys = pgTable('anthropic_admin_key', {
	ciphertext: text('ciphertext').notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
	// Last 4 characters, so the page can say which key is connected.
	hint: text('hint').notNull(),
	userId: text('user_id')
		.primaryKey()
		.references(() => user.id, { onDelete: 'cascade' }),
})

// Last 30-day Console spend the browser extension read with the user's Console session,
// for accounts that cannot create an Admin key (individual Console orgs).
export const consoleSpend = pgTable('console_spend', {
	spend: jsonb('spend').$type<ApiKeySpend>().notNull(),
	syncedAt: timestamp('synced_at', { withTimezone: true }).notNull(),
	userId: text('user_id')
		.primaryKey()
		.references(() => user.id, { onDelete: 'cascade' }),
})

export const groupsRelations = relations(groups, ({ many, one }) => ({
	devices: many(devices),
	owner: one(user, { fields: [groups.ownerId], references: [user.id] }),
}))

export const devicesRelations = relations(devices, ({ one, many }) => ({
	claudeAccount: one(claudeAccounts, { fields: [devices.claudeAccountId], references: [claudeAccounts.id] }),
	events: many(usageEvents),
	group: one(groups, { fields: [devices.groupId], references: [groups.id] }),
	user: one(user, { fields: [devices.userId], references: [user.id] }),
}))

export const usageEventsRelations = relations(usageEvents, ({ one }) => ({
	device: one(devices, {
		fields: [usageEvents.deviceId],
		references: [devices.id],
	}),
}))

export type Device = typeof devices.$inferSelect
export type Group = typeof groups.$inferSelect
export type UsageEvent = typeof usageEvents.$inferSelect
export type UserSettings = typeof userSettings.$inferSelect
export type LimitSample = typeof limitSamples.$inferSelect
export type LimitChangePoint = typeof limitChangePoints.$inferSelect
export type ClaudeAccount = typeof claudeAccounts.$inferSelect
