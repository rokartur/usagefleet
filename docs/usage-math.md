# Usage math

Everything numeric on the dashboard comes from `packages/shared/src/usage/` (pure,
vitest-covered) plus the split in `apps/server/src/lib/data.ts`. Read this before changing a
number; the failure mode is silent and plausible-looking. Below, `usage/fold.ts` is
under `packages/shared/src/` and `lib/data.ts` under `apps/server/src/`.

## Fold before you sum

Claude Code writes one JSONL line per streamed content segment, all sharing one
`message.id`, each carrying a *growing* usage object. Summing raw rows
double-counts by a large factor.

`foldEvents()` keys by `(messageId, requestId)` — falling back to the row's own
`uuid` — and keeps the row with the **largest** total, i.e. the terminal segment.
Its `ts` is therefore the response's end; the first segment's time survives as
`startedAt` (`MIN(ts) OVER` the fold key in `loadRecentEvents`), which is about
when the request started. `sumTokens()` is for already-folded input only.

One row outranks the largest total: the one the pool booked itself (`uuid` under
`POOL_UUID_PREFIX`). It is the server's own reading of the upstream reply, and a pool client also
holds a device token: it could post a larger row under a cheap model for the same message and
take its real cost out of its group's share. Ingest refuses the prefix from a collector for the
same reason, since a row taking the uuid first would make the pool's booking a dropped duplicate.

SQL aggregates do the same fold in-database (`loadRecentEvents`,
`loadDailyAggregates`, `loadWindowAggregates`):
`DISTINCT ON (fold key) ... ORDER BY` the one order every query shares, `lib/data.ts::FOLD_ORDER`
(the pool's row, then the largest total, then the earliest). If you write a new query over
`usage_event`, copy that shape.

Code that sums asks for `usage/fold.ts::FoldedRecord`, which only the fold makes, so a raw row
does not compile there.

### A finished period is folded once

Rows are only ever added to `usage_event`, so what a past day or window folds to is kept in the
process (`lib/closed-usage.ts`) and only the end that still moves is read again: today and
yesterday for the history (`dailyRows()`), the windows that ended in the last day
(`loadWindowAggregates()`), the last ten minutes for the live split and the guard
(`recentEvents()`). A restart costs each user one full fold, in chunks of a week.

- A range is folded with a day of rows on both sides (`lib/closed-usage.ts::FOLD_REACH_MS`), and a
  message counts in the range its largest row is in. Two rows of one message more than a day
  apart would count twice; a response does not stream that long.
- **Invariant:** every write to `usage_event` goes through `insertUsage()`, which forgets the days
  and windows a late row lands in (`forgetClosedUsage()`). An insert beside it leaves a machine
  that was offline out of the history until the next restart.
- **Invariant:** a write that moves a device to another group or deletes a group calls
  `forgetAllClosedUsage()`: rows with no group of their own read the device's current one.

## Token vocabulary

- **total** = input + output + cache_creation + cache_read.
- **billable** (`billableTokens`) excludes cache_read — replayed context, ~97% of
  raw totals. Display metric only.
- **cost** (`pricing.ts`) is what the group split actually weighs: public API list
  prices per model, output 5×, cache write 1.25× (5m) or 2× (1h), cache read
  0.1×. Prices refresh from LiteLLM's map once a day per process (Anthropic, plus OpenAI
  and xAI for the pool's Codex and Grok accounts), falling back to hardcoded Claude tiers
  offline: an unknown GPT or Grok model is priced as Sonnet. The map is a file on a third
  party's branch, fetched unpinned so that new models get a price, and a price is the weight
  of every split and every cost limit: `parsePriceFeed()` keeps an entry only when each of its
  rates is inside the band real list prices span, and a refresh replaces the whole map. Cache writes are priced by the per-TTL breakdown the
  log carried (`cache_creation_5m/1h_tokens`, reported by the collector) where
  present: Claude Code's `cache_creation`, pi's `cacheWrite1h`, the agent's
  `cache_write_1h`, and for jcode/pj the `anthropic_cache_ttl_1h` key of their
  `config.toml` (default on; today's value applies to past turns too). Only the
  untagged remainder (legacy rows, lines from older pi and agent builds) prices
  at 5m, the API default when a request names no TTL. There is no user setting.

Cost is an estimate for a subscription account. It exists because Anthropic's
limits are cost-shaped, not token-shaped, so it is the least wrong weight for
apportioning a percentage.

## Windows

- **5h window**: Anthropic's, not ours. The collector reports the open window's
  utilization together with its `resets_at`, and the dashboard anchors on that
  instant. There is no local block-boundary reconstruction from event
  timestamps — an earlier ccusage-style implementation was deleted once the
  collector began reporting the real numbers.
  Ultra plans have none: the collector flags it (`noFiveHourWindow`), the
  account's 5h columns go null after the last window resets, and
  `hasFiveHour: false` hides every 5h view. The session split then reads 0 and
  can never block a prompt.
- **Weekly window**: Anthropic's too — anchored on the reported `resets_at`
  minus 7 days, clamped to at most 7 days ending now so a stale reset can't
  widen the split window. A reset more than one whole window ahead is discarded
  as not this window's: `resets_at` is device-reported and range-checked nowhere
  on the way in, and taken literally it would open the window in the future,
  leaving it empty so no rise would have events behind it (`windowStartOf`). The `user_settings` weekday/hour survive only as the
  past-windows grid fallback (`weekWindowStart` in `window.ts`) for an account
  that has never reported a weekly reset.
- **Past windows** (`windowSpans`): the recorded utilization samples ARE the
  boundaries — each sample's `window_start` is a real reset instant minus the
  window length. Anthropic's windows are not on a fixed grid (after idle the
  next one starts at the first prompt), so only time no sample covers is filled
  with `pastWindowStarts` grid guesses strided from the *current* `resets_at`,
  clipped where they overlap a real window. The window containing `now` is
  excluded.

## The percentages

The headline 5h and weekly numbers are Anthropic's own utilization, read by the
collector (oauth/usage for subscriptions, rate-limit headers for API keys) and
stored on `claude_account` — one row per Anthropic subscription, since
Anthropic meters each one separately. Stored with one decimal (`real` columns):
the budget scale multiplies by the group count, so integer storage would
amplify quantization. Display rounds once, at the end. Until a collector
reports once, that account shows `connected: false`.

Everything below happens per account. Each usage row carries the account that
metered it (`usage_event.claude_account_id`: the accountUuid the collector read
from `~/.claude.json` when it sent the batch, else the device's account at
ingest), so a machine that switches Claude accounts leaves its history where it
was billed. The device's *current* accounts (every account its latest round of
limits posts named, `device_account` via `withAccountIds`, plus
`devices.claude_account_id`) only decide where its group takes a budget slice; its
guard reads the account the asking harness names. Devices that never report a login fold into the
unidentified bucket, or into the only account there is.

Groups follow the same rule. Each row carries the group its device was in when
the row came in (`usage_event.group_id`), so moving a machine to another group
moves only its later usage: the group it left keeps what it burned. Before
migration 0038 the split read the device's current group, so a move rewrote the
open week: under enforced blocking a group over its slice could move its
heaviest machine away and hand the whole week to another group. 0038 stamped only
the last 8 days: older rows still follow their device, but only the history
explorer and never-frozen past windows read them, not a live split. A read takes
`lib/data.ts::GROUP_ID`, never `devices.group_id` alone.

`splitByShare()` (`lib/data.ts`) apportions one official percentage across
groups by **delta attribution**: every limits post that moved a window's pct
appends a timestamped change point (`limit_change_point`, written by
`recordLimitChangePoint`, pruned past the longest window), and each *rise*
between consecutive readings is split by the estimated cost of the folded
events inside that interval (`riseWeights`). A percentage point is charged to
whoever was active when it was burned, not smeared over the whole window — the
group that worked all night keeps its 30% even when another group out-spends it
in the morning. Details that matter:

- The window opens at 0% by definition; a synthetic final reading at
  (`now`, official pct) carries any rise not yet recorded. With no change
  points at all this collapses to one interval = the classic whole-window cost
  split, so the fallback is the algorithm's own degenerate case.
- Only **rises** are recorded. Anthropic's utilization does not fall inside a
  window, so a fall means two devices on one account read the endpoint moments
  apart and their posts landed out of order (`at` is receipt time). Storing that
  dip would make the recovery back to the true value read as an extra rise,
  inflating the denominator and diluting every real group. A reset needs no row:
  the write compares only against the current window's points, and `riseWeights`
  anchors each window at 0.
- The exception is an **early reset**: Anthropic can drop a window's pct mid-window
  and keep the same `resets_at` (seen in November 2026: a full weekly limit fell to
  28%). A fall of `EARLY_RESET_DROP_PCT` (10) points or more is recorded, and
  `sinceEarlyReset()` makes `riseWeights` and the session pace read only what
  follows it, opening at the last reading before the drop. Without that row no
  later reading rises past the old peak, so every rise until `resets_at` went
  unattributed while the old peak's rises, scaled down, still split the headline.
- Event timestamps come off the device's clock, change points off ours. Ingest
  measures the difference from the `sentAt` the collector stamps at upload and
  shifts the batch onto server time (`usage/clock.ts`), so a drifting
  machine's rows land in the interval that actually caused the rise instead of
  handing it to a neighbour. A single reading is drift *plus* transport, and the
  collector stamps `sentAt` once per batch and reuses it across retries, so a
  retried upload looks minutes behind. Both inflations are one-directional and
  transient while a clock offset is persistent, so the device keeps the
  **minimum** over an hour-long window (`devices.clock_offset_ms`), the same
  reason NTP filters on minimum delay. Inside a window the held value can only
  fall, so the window is re-armed once it ages out; that bound is what limits how
  long a clock that moved the other way (an NTP step after a resume) keeps being
  corrected by a stale offset. Unmeasurable
  drift (collector too old to send `sentAt`, offset too large to be a clock)
  holds the last known value and the future-clamp stays as the guard.
- A message is placed at one instant when matched against a rise: its end by
  default, its start when the account's calibration says so (`anchorTs`). The
  two differ only for a response that streamed across a reading, but those are
  the expensive ones, and with the wrong anchor their rise lands in an interval
  with no events and reads as outside the fleet. Which end Anthropic's meter moves
  at is not documented, so it is fitted, not guessed.
- Every rise is stored; readings closer than **one minute** merge into one
  interval at read time. A minute is the collector's poll period, so two
  readings inside it are one moment seen by two machines. This used to be five
  minutes, on both sides, to absorb the unmeasured delay between an event's
  timestamp and the moment its tokens reach Anthropic's meter. Measured since
  (cross-correlating per-minute cost against rises on real accounts) that delay
  peaks at about a minute, most of which is the poll period itself — while the
  five-minute bound was dropping ~25% of all rises and moving group shares by up
  to 6 points. Worse, it merged idle intervals into active ones, pinning
  off-fleet usage on whoever was active next to it. What remains of the
  delay is fitted per account (see *Calibration*) instead of guessed at.
  The merge interval is the attribution resolution: inside one, we are back to
  splitting by cost.
- A rise over an interval with no priceable events (usage from before the
  collector ran or from a device outside the fleet) goes to no group. The
  groups then sum below the official pct and the meter shows the gap as
  "Outside the fleet" (`Meter` in `LiveDashboard.tsx`). Spreading it instead
  handed one prompt after a long idle the whole climb someone else made. Only a
  window with no readings at all falls back to plain cost share.
- Only identified accounts get change points. The `ext_id = NULL` bucket can
  hold several logins at once, whose interleaved readings would look like one
  account sawtoothing and invent rises; those accounts keep the cost split,
  which reads no series shape.
- Weights are pct points, scaled down only when a downward correction leaves
  the official pct below the sum of rises; concurrent activity inside one interval still
  splits by cost, which is as far as Anthropic's aggregate number can be taken.

### Calibration

The cost that weighs an interval is API list prices, which are only a proxy for
Anthropic's limit meter — and a measurably biased one. An account with enough
recorded history fits its own weights instead (`usage/calibration.ts`,
stored on `claude_account.calibration`, refit at most daily off the back of a
limits post — there is no scheduler, and reports arrive every minute anyway).

Each interval between two change points is a labelled example: Anthropic's own
rise, against the list-price cost of what the fleet did in between, split into
four buckets (input, output, cache write, cache read). Non-negative least
squares fits one multiplier per bucket, plus a meter lag and a cost anchor
(response start or end) chosen by the same held-out score. On the account this was developed against, that halves held-out
error versus list prices (35% → 18% MAPE), almost entirely by discovering that
**cache reads barely move the limit at all** — the price list charges them 1/50
of an output token, the meter closer to 1/800.

What keeps this honest:

- Weights are fitted on the older 70% of the history and scored on the newer
  30%. A fit that does not beat list prices on data it never saw is discarded
  and the account keeps the list-price split. Fleets whose rises are driven by
  machines outside them never produce a calibration, which is the correct
  outcome: their rises genuinely are not explained by their events.
- No bucket may stray more than 20× from the scalar the baseline fits. A bucket
  the account barely uses carries no signal, and least squares will hand it an
  enormous weight that costs nothing on the fitted data and misattributes wildly
  the first time it is used in earnest.
- Intervals no event falls in are excluded from the fit. Asking the weights to
  explain a rise from nothing is how a fit learns garbage.
- The fit prices the same events the split weighs: scoped by the account
  view's own absorption rule, so a single-account fleet's unstamped devices
  count in both or neither. A narrower set would fit weights on fewer dollars
  than the split later prices, and the held-out gate could not object — train
  and test would be missing the same events.
- The fit walks the merged series, through the same `mergePoints()` the split
  uses. Change points are stored at full resolution, so several devices reporting
  the same climb seconds apart leave sub-poll intervals in the raw log — fitting
  on those would certify a sampling production never sees, and the held-out gate
  could not catch it because train and test would share the bias.
- Every consumer of a split reads the same weights: the live cards and the
  past-windows card both price with the account's calibration and place events
  with `anchorTs()` and its `lagMs`, as the fit did. A reader on other weights
  makes one window read two ways, and the held-out gate certified neither.
- Only ratios between buckets reach the split, since each rise is divided by
  cost share inside its interval like any other cost. The absolute scale (pct per dollar) is
  fitted too, and is what a forecast would need, but nothing reads it yet.

`groupBudgetPct()` then scales a share into what the UI shows:
`round(exactPct / slice)`. `slottedGroups()` decides the slices: only groups
holding a live (non-revoked) device on *this* account get one — a group that
never touches a subscription cannot eat its budget, and a group whose only device
was revoked stops claiming a slice (its historical events still weigh in the
split). Each such group's slice is its own `slice_pct` of the account, set by the
owner, so **a group at 50% sitting at half the account reads 100%**. The slices are
not normalized: they may add up to less than 100% (the rest is nobody's) or more
(the owner overbooked on purpose). A watch-only group (e.g. a VPS you want to see but not budget) gets no
slice and is scaled by 1,
i.e. it reads its plain share of the account. What it spent comes off the top
first: slotted groups slice the `100 - watch%` left in that window, so with watch
at 10% and two groups at 50% each budget is 45% of the account. So is a group with no live device
left on the account: it switched away, so it holds no slice there, only history.
Deliberately uncapped: past 100% that group is eating another's slice, which is
the thing worth seeing. Rounding happens once, at the end — rounding the share
first would multiply the error by 1/slice.

An account under an admin's `enforced_blocking` reads every non-watch-only group
at an equal `100 / n` percent with both switches on, whatever is stored (`enforceGroups()`), so the
owner cannot dodge the guard with a heavy group. Watch-only groups keep their
stored settings and stay off the top: two groups and a watch one split 50/50, and
the guard leaves watch-only devices to their own toggle. Every split loads its groups through
`loadSplitGroups()` for that; a new one reading `groups` directly would bypass it.
**Invariant:** under `enforced_blocking` no path puts a device into a watch-only group, which
sits outside the guard: `ownedGroupId()` refuses the choice, and `ensureDefaultGroup()` and
`deleteGroup()` make a fresh Default instead of falling back to one. A new path that assigns a
group goes through one of them.

A group may also carry a dollar cap per 5h and per weekly window
(`session_cost_limit_usd`, `weekly_cost_limit_usd`): its list-price cost in the window
(`sessionCostUsd`, the sum of its models' `costUsd`) read against the cap. It blocks
under the same switch as the window's percentage (`groupBlock()`), and the block reports
the cost as a percent of the cap.

The group table also carries the plain cost-share figure (“by cost”) beside the
attributed one whenever the two disagree — the same split as if the account had
no change points, kept visible as a second opinion on the attribution.

Per-model limits (e.g. the Fable weekly cap) get their own change-point series,
keyed by model id instead of `''`, and the same delta attribution as a whole
window — without it a device uploading a backlog could rewrite a model's entire
window on cost alone. The window length is parsed from the header key (`5h`,
`7d`, …). Cost share remains the fallback when a model's series has no rises.

## Pooled accounts on one card

A device that logs in through the pool spends the pool, not one account, so the web
client folds each provider's pooled accounts into one live dashboard (`stackPool()` in
`apps/web/src/lib/stack-pool.ts`). Percentages stay in points of one account and sum:
two accounts at 44 and 0 read 44 of 200. A group's slice is of the whole pool
(`poolBudgetPct()`, `groupBudgetPct()` over the pool's account count): a group at 10%
of a two-account pool holds 20 points, wherever it spends them. Dollars sum the same way.
The server still splits per account; nothing here is stored. The guard and the pool block
read the same stacking on the server (`stackForBlock()` in `apps/server/src/lib/data.ts`),
so a group refused there is the group the card shows past 100%.

## Past windows card

Claude reports only the currently open window, so `recordLimitSample()` upserts
the running peak per `(claude_account, window, window_start)` on every limits post.
`getWindowHistories()` turns those samples into real window boundaries
(`windowSpans`, see above), aggregates tokens between them in SQL, and splits
each closed window across groups — real recorded utilization on real
boundaries, not a reconstruction from token counts. Windows nobody sampled
show tokens only, on grid-guessed (possibly clipped) spans.

A closed window's split is **frozen** once: `freezeClosedWindows()` runs off
the back of a limits post, and for every window that closed between 15 minutes
and a day ago it runs the live card's `splitByShare()` (delta attribution, the
account's calibration) over that window's events and change points, reads each
group against the slices held at that moment (`frozenSplit()`), and stores the
result on `limit_sample.split`. The 15 minutes let every online collector land
the window's last events; the day bound keeps a window nobody reported after
from being frozen against slices from long after it. A frozen window therefore
reads on this card exactly as it read on the live card when it closed, and a
regroup or the change points ageing out (a week) does not rewrite it. Events a
machine uploads after the freeze show in the token column, not in the split.

A window that never got frozen (closed before this existed, or no limits post in
the day after) falls back to **whole-window cost**: its one recorded peak split
by each group's cost share, with the account's calibrated prices, against
today's slices (`slottedGroups()` on the current devices). That fallback can
disagree with what the live card showed, by method, not bug.

The per-window bars are **account shares** (`accountPct`): a group at half the
account reads 50% there. Above them, each group's average and worst window are
read **against its budget slice** (`budgetPct`, same `groupBudgetPct()` and
watch-only rule as the live cards), so that same group reads 100% when it holds
half.

## Usage explorer

The explorer (`UsageExplorer.tsx`) and the overview's trend are one client-side pivot
(`lib/usage-view.ts::usageView`) over the same all-time `HistoryRow[]` the history route
already loads: pick a period, a metric (cost, billable, total, input, output, cache read)
and a dimension (group, model, device, source), and it buckets by day or by month once
the span passes `MAX_DAILY_COLUMNS`. It adds no math of its own — token metrics come from
`billableTokens`/`recordTotal` in `usage/fold.ts`, cost is the per-cell
`costUsd` the server already priced. Nothing here is limit-shaped either.

## Check a change

New math is a pure function in `packages/shared/src/usage/` with a test; routes and
components consume it. Run the file that pins what you touched:

- `bunx vitest run usage.test daily-agg` in `packages/shared`: the fold and the aggregate sums.
- `bunx vitest run limits calibration clock` in `packages/shared`: the reading merge, the
  early reset, the fit with its held-out gate, the clock offset.
- `bunx vitest run data` in `apps/server`: the past-window construction, `groupBudgetPct()`
  and `splitByShare()`, i.e. the budget-slice rule, the delta attribution (rise per
  interval, unexplained rises left out, the no-points fallback) and the cost weighting
  that feeds it, including the window bounds and the zero-cost case.
- `bunx vitest run stack-pool` in `apps/web`: the pooled card.
