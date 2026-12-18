# Collector internals

`apps/cli` — `@usagefleet/cli`. Zero runtime dependencies, Node ≥ 20, one
process per machine. User-facing usage lives in
[`apps/cli/README.md`](../apps/cli/README.md); this is how it works inside.

## Commands

`index.ts` dispatches: `login` (pairing, interactive setup + autostart),
`run` (one cycle), `watch` (the daemon loop), `limits` (one limits report),
`guard` (the prompt hook's entrypoint, unadvertised like `watch`), `status`, `config` (file path + env reference),
`update`, `notify-test`, `uninstall`, `completion` (zsh/fish scripts).

The command list itself lives in `completion.ts` and drives both `help` and the
generated completion scripts — add a command there, not in two places. Some
entrypoints are deliberately missing from it, so they dispatch without being
advertised: `watch`, which is what the installed service runs rather than
something to type, `--version`/`-v`, since bare `usagefleet` already prints
the release in its header, and `install`/`init`, the former names of `login`,
which keep working for commands already pasted into scripts.

`login` also writes the completion scripts to where each shell loads them
(`installCompletions`), appending an `fpath` block to `.zshrc` when zsh needs
one. It runs after the service so a completion failure can never fail the
install, and self-update re-runs `login`, which keeps completions in step with
new commands.

## Agent only

`login --only agent` saves the scope in the store before starting the service.
`loadConfig()` disables all other scan roots, including explicit overrides.
The collector skips Claude Code account detection and credential reads, and
reports limits for the Anthropic logins in agent's accounts file. After the
service restarts, login removes the other UsageFleet hooks. Each watch tick
maintains only the agent plugin. A plain login preserves this scope, including
during self-update. `login --only all` restores the default scope.

## The watch loop

Every `USAGEFLEET_INTERVAL` seconds (default 15) `runOnce()`:

1. `scanner.ts` lists `*.jsonl` under the watched roots — `~/.claude/projects`,
   Claude Desktop's Electron userData sessions, and any Pi session dirs. Only
   files inside a `.../.claude/projects/...` subtree count as usage logs; the
   desktop root also holds `audit.jsonl`, a full duplicate of the same uuids.
   `watch` re-reads only folders whose mtime moved since the last cycle (a new
   log moves it, an append does not); a folder changed in the last 10 s is
   always re-read, since a coarse mtime clock can hide a second change.
2. `tailer.ts` reads each file from its stored byte offset (≤16 MB per file per
   cycle), `parser.ts` turns lines into `UsageRecord`s. A log line is text any local
   program, or a checked-out repository's branch name, can shape, and the server answers
   a record past one of its ceilings with `400`, after which the collector retries the
   same offset for ever. So `fitRecord()` cuts or drops what is too long and skips a
   record whose id or counts cannot pass, before anything is batched.
   **Invariant:** the ceilings in `parser.ts` are the server's `RecordSchema` ones; raise
   one there first, or a collector stalls on the record it now lets through.
3. `uploader.ts` posts them in batches of ≤1000 (the server's `BatchSchema` cap)
   with retry + backoff. Each batch also carries `accountExtId`, the Claude
   account `~/.claude.json` names at send time, so the server books it on the
   account that metered it across a `/login` switch. A pi session pinned to one
   account by a `{"customType":"claude-account","data":{"uuid"}}` line books every
   later record in its file on that uuid instead, so concurrent pi sessions on two
   accounts stay apart; the file's offset state carries it. The agent CLI
   (`~/.agents/sessions/<id>.jsonl`) switches accounts between requests, so each of
   its `usage` lines names the `provider` and Claude `account` that served it and
   books on that; lines without an account (API keys, agents before it stamped one)
   and other providers are skipped. `/clone` copies lines into a new session, so they
   key on the response `id`. The batch goes out with
   `tokenFor(cfg, accountExtId)`: the token `login` bound to that account in the
   store's `accountTokens`, else the default one. Limits reports and `guard` pick
   their token the same way, so an account in another fleet never reports here.
   Each batch carries `sentAt`, this machine's clock at
   send time; the server measures its own receipt time against it to correct the
   device's clock drift, without which usage lands in the wrong attribution
   interval. It is stamped once per batch, so a retried upload reports the first
   attempt's time — the server compensates by keeping the minimum over a window.
4. The new offset is committed **only after** the server acknowledges — hence
   at-least-once delivery and the server-side dedup on `(userId, uuid)`.
5. Offsets for files that no longer exist are pruned, so a long-lived install
   doesn't grow one state entry per session forever.

jcode sessions don't fit the tailer: `~/.jcode/sessions/session_*.json` is rewritten
whole, and `*.journal.jsonl` beside it is appended per turn and folded back into the
snapshot at checkpoints. `jcode.ts` re-reads both when either file's mtime moves,
keys turns on their message id (an interrupted checkpoint leaves one in both) and
sends only turns newer than the session's stored `uploadedThrough` timestamp, which
is committed like an offset. Only `claude`/`claude-oauth` providers count;
`claude-api` is a billed key. jcode keeps its own Anthropic logins and names none per
session, so its turns book on the owner of the login active in the `auth.json` beside
its sessions dir, resolved through the OAuth profile endpoint at upload time; when
that fails, on the account `~/.claude.json` names.
pj, a jcode fork, writes the same files under `~/.pj/sessions`; the same reader
sends them as source `pj`.

A `400`/`422` means the server parsed the request and rejected the *records*, so
the chunk is split and each half retried: one malformed line costs one record
instead of the whole batch. `402` parks the device (device limit) without losing
data; uploads resume when a slot frees up.

On the same loop, less often: the limits report every
`USAGEFLEET_LIMITS_INTERVAL` seconds and a self-update check every
`USAGEFLEET_UPDATE_INTERVAL` seconds (default 6h, or 5 min with a nonblank `GITHUB_TOKEN`). The limits default is
source-aware: 60s for subscription logins (the oauth/usage read below is free)
and 300s for API keys (each reading costs a billable token).

## Limits reporting

`claude-creds.ts` finds the local Claude login — subscription OAuth (macOS
Keychain or `<config dir>/.credentials.json`, refreshing an expired token) or an
API key. For a subscription login `claude-limits.ts` asks `api/oauth/usage` —
the undocumented endpoint Claude Code's own `/usage` screen uses. It is
free (no billable ping), returns the exact account-wide 5h/7d percentages that
screen shows, and is the source of the per-model caps ("Fable · 24% used").
When it answers, that IS the report and nothing else is sent to Anthropic.

Ultra plans have no 5h window. When `five_hour` carries no utilization and
`limits[]` is non-empty but lists no `kind: "session"` entry, the report sets
`noFiveHourWindow: true`. A missing `limits[]`, or one that still lists a
session limit, reads as a dropped window instead, and the flag stays off. The
server clears the account's 5h columns only after the stored 5h window has
reset, so one odd payload in the middle of a Max session changes nothing. The
dashboard then hides the 5h meter, the 5h group bars and the 5h past windows
(`hasFiveHour`), and `status` and `limits` print only the weekly window.

Before posting, the collector asks `api/oauth/profile` who owns the token and
skips the cycle if that is not the account `~/.claude.json` names. Claude Code
writes the two files separately, so during `/login` they can disagree, and a
reading tagged with the wrong account blocks that account's real rises until its
window resets. If the profile call fails, the collector posts anyway.

When oauth/usage yields nothing (down, or a changed shape), the collector
**skips the cycle** rather than report degraded numbers: the server keeps its
last-good percentages and `guard` has its own staleness rule. There is no
header fallback for subscriptions — on sub accounts the `-utilization`
response headers now carry a 0–1 fraction that would read 100× low, and one
such post would overwrite the account's last-good reading.

API keys can't call oauth/usage; they use a **1-token** request to
`api.anthropic.com/v1/messages` purely to read the response headers:
`anthropic-ratelimit-unified-{5h,7d}-*` plus per-model variants like
`...-7d-fable-utilization` (on API keys these still read 0–100). That is why
the limits leg is rate-limited separately from the usage scan: on the header
path every reading costs a billable token.

The parsed report goes to `POST /api/v1/limits`. oauth/usage reports **0–100
percentages** (`utilization`/`percent`), so parsing is a clamp keeping one
decimal — the server multiplies the group split by the group count, so integer
rounding here would amplify on the dashboard. There is deliberately no "0–1
fraction" normalisation on the header path: `1` would mean 1%, and reading it
as 100% would drive the headline number, the critical desktop notification and
`guard`'s prompt block, every time a window has just reset.

For a subscription login the report also names **which Anthropic account** it
describes: `claude-account.ts` reads `oauthAccount` out of Claude Code's own
`~/.claude.json` (a local file read, no network, no credentials). The server
keeps one set of percentages per account, so two machines on two different
subscriptions stop overwriting each other. An API-key login has no account
identity and reports none; the server buckets those together.

Every per-login path hangs off `claudeConfigDir()` (`paths.ts`), i.e. honours
`CLAUDE_CONFIG_DIR`, so a second collector started against a second config dir
reports the second subscription. With that variable set the macOS Keychain is
deliberately not consulted: its item is global and belongs to the default login,
so falling back to it would report one account's limits under the other's uuid.
`service.ts` bakes the variable into the launchd/systemd unit for the same
reason, and `hook.ts` bakes `USAGEFLEET_CONFIG` into the prompt-guard hook as
`guard --config <path>` so the guard resolves the same store the collector
writes. The hook is exec form (`command` + `args`, Claude Code 2.1.139+), spawned
without a shell: on Windows shell form runs through Git Bash or PowerShell, and
no one quoting works in both.

The unit *name* is not per-config, though: the launchd label, systemd unit and
Scheduled Task name are constants, so only one collector can be installed as a
service. A second `login` rewrites the first one's definition; the second
account has to be run by hand.

`notifier.ts` compares each window's utilization against ascending thresholds
and fires one desktop notification per threshold per window via `notify.ts`
(UsageFleet.app / notify-send / PowerShell toast). The thresholds come from a
mode (`NOTIFY_MODES`): `off`, `quiet` (95, 100), `standard` (80, 95, the default),
`steady` (every 10 from 50, then 95, 100) and `critical` (80, 90, 95..99, then
every 0.1 up to 100). The mode is resolved env (`USAGEFLEET_NOTIFY_MODE`) → file
(`notifyMode`) → the one set for this device on the Devices page → `standard`;
the server's pick rides back on the `GET /api/v1/limits` the collector already
makes for the group slice, so it costs no extra request. An explicit
`USAGEFLEET_NOTIFY_THRESHOLDS` / `notifyThresholds` list replaces the mode's
thresholds (one decimal kept, so 99.1 is expressible); `off` and
`USAGEFLEET_NOTIFY=0` beat everything.

The per-window marks live in the store, so a new window re-arms them. A reset
time that moves by under a minute is the same window: oauth/usage jitters
`resets_at` by milliseconds between requests. Within a window the mark only
follows pct down by more than `REARM_MARGIN` (5 points): a group's slice is
derived and wobbles between readings, and a mark that tracked every dip would
re-alert each time pct straddled a threshold. `critical` urgency (sticky on most
Linux daemons) goes only to the alert that crosses into 95+ from below (even one
that jumps straight to 97) and to 100, so the dense tail does not pile up unread
notifications.

With `notifyReset` (`USAGEFLEET_NOTIFY_RESET`, off by default) a window that
crossed a threshold also gets one "limit has reset" notification, on the first
reading after its stored `resetsAt` has passed. Only that time check tells a
reset apart from a window starting: an idle account reads `resets_at` null, and
null to a new time is a rollover too.

On macOS the npm package carries `dist/UsageFleet.app`, a small Swift app
(`apps/cli/macos/`, built in `release.yml`) that posts through
UserNotifications under its own name and opens the dashboard on click. The CLI
copies it to `~/Library/Application Support/usagefleet/` (`uninstall` removes it) and runs it from that
one path; macOS keys the notification permission to its bundle id
(`dev.usagefleet.notifier`), so updates keep it. Ad-hoc signed: npm sets no
quarantine flag, so Gatekeeper never assesses it. Without the app (dev runs)
the CLI falls back to `osascript`.

## Prompt guard

`usagefleet guard` is a Claude Code `UserPromptSubmit` hook, installed into
`~/.claude/settings.json` by `hook.ts`. There is no device-side off-switch:
whether a device blocks is set on the dashboard. `installGuards()` in
`service.ts` writes it at `login` and again at the start of every `watch` tick,
so a deleted hook (or a `disableAllHooks` in that file) is undone within one
interval; each install skips the write when nothing changed. It asks
`GET /api/v1/limits`; exit 2 refuses the prompt with the stderr message, exit 0
lets it through. Nothing is printed on stdout — on this hook stdout is injected
into the model's context.

The same guard covers every other harness the collector counts, each only when
its home already exists, with the Claude hook's lifecycle (written by `login`,
restored by every `watch` tick, removed by `uninstall`):

- pi: `pi-hook.ts` generates a self-contained extension into
  `~/.pi/agent/extensions/usagefleet-guard.ts` whose `input` handler runs the baked
  `usagefleet guard --harness pi` and refuses the prompt on exit 2.
- jcode and pj: no prompt hook exists, so `jcode-hook.ts` adds
  `usagefleet guard --harness jcode` to `pre_tool` under `[hooks]` in
  `config.toml`, editing only that key's text. Exit 2 refuses each tool call, so
  over budget the model can answer but not act. A shape it cannot edit without a
  TOML parser (dotted `hooks.pre_tool`, multi-line strings) is reported, not touched.
- agent: `agent-plugin.ts` runs `agent plugin install usagefleet` when the plugin
  is missing and drops it from `disabled_plugins`. The plugin is the guard there
  and names each session's account itself.

`--harness` picks the account asked about: Claude Code's from `~/.claude.json`,
else the one `reportLimitsOnce` last saw that harness signed into (`logins` in the
store, refreshed every limits cycle). It goes out as `?account=<uuid>` with that
account's token, because one machine can run pi on another subscription than
Claude Code. A harness whose login is unknown asks without it and gets the
device's last reported account.

It **fails open** by design: offline, timed out (5s), non-OK
response, junk JSON, or a server too old to send the fields all return 0. Only an
explicit `blocked: true` blocks. A tracker outage must never stop someone from
working. The one local exception: no device token while the hook is installed
exits 2 with "Run `usagefleet login`", so deleting the token cannot bypass it.

The server fails open too: it only answers `blocked: true` while the account's
last reported utilization is under 15 minutes old. Limits reporting needs live
Claude credentials and can stop while usage upload keeps working, so without
that window a frozen percentage would refuse prompts indefinitely. Raising
`USAGEFLEET_LIMITS_INTERVAL` past 15 min therefore turns blocking off.

## State and config

One file: `~/.config/usagefleet/config.json` (`XDG_CONFIG_HOME` honoured,
`USAGEFLEET_CONFIG` overrides the path) holding settings, tail offsets and
notification marks. Every write goes through `atomic-write.ts` — tmp file →
fsync → rename → fsync dir, with a per-pid tmp name so a manual `run` alongside
the installed service can't publish a corrupt half-write. The offsets make the
file large (about 0.5 MB for 2,000 logs), so `updateStore` skips a save that
changes nothing. That is why an idle minute writes nothing: notification marks
keep a window's first `resetsAt` through the jitter, and the cached limits
reading refreshes its `at` only every 10 minutes while the numbers hold.

Every knob is a top-level file key (`interval`, `limitsInterval`, `batch`,
`notifications`, `notifyMode`, `notifyThresholds`, `update`, `updateInterval`, plus
the dirs and `token`) with a matching env var that overrides it:
`USAGEFLEET_TOKEN`, `_PROJECTS`, `_DESKTOP`, `_PI`, `_JCODE`, `_PJ`, `_BATCH`, `_INTERVAL`,
`_LIMITS_INTERVAL`, `_UPDATE`, `_UPDATE_INTERVAL`, `_NOTIFY`,
`_NOTIFY_MODE`, `_NOTIFY_THRESHOLDS`. Resolution is env → file → default
(`positiveNumber`/`flagOff` in `config.ts`); `normalize()` in `store.ts` must
list each key or the next rewrite drops it (tripwire test in `store.test.ts`).

The server is not among them. `endpoint()` in `config.ts` is the origin
`login --endpoint <url>` stored in `config.json`, else `https://usagefleet.com`:
the request carries a device token and a log of what the machine is working on,
so only `login` sets the destination and no env var can redirect it (test in
`config.test.ts`). `parseEndpoint` keeps the origin only, and `login` exits
non-zero on a value that is not an http(s) URL rather than fall back to the
hosted service. A `login` without the flag keeps the stored server (self-update runs one), and
`--endpoint https://usagefleet.com` returns the collector to the hosted one. The web app
prints the flag in its install command on every origin but the hosted one
(`installCommands()` in `packages/shared/src/install-command.ts`), or a self-hoster's
token would go to the hosted service.

A token belongs to the server that issued it. `pairDevice()` in `login.ts` changes the
server only together with a token named in the same command and forgets the per-account
tokens kept for the old one, so no stored token is ever sent to a server it was not made
for. Every request to the server is sent with `redirect: 'error'`: a redirect would carry
the device token to whatever origin the answer names. `login --token-stdin` reads the
token from a hidden prompt or a pipe (`readDeviceToken()`); the positional form still
works for the command the web app prints, and leaves the token in shell history and in
the process list while it runs.

## Autostart (`service.ts`)

User-scoped on every OS, never root: launchd `LaunchAgents` plist (macOS),
systemd `--user` unit (Linux), Scheduled Task at logon driven by a hidden VBS
launcher (Windows, because a compiled console binary would flash a window).
Installs resolve the binary through a stable bin dir, since the service starts
with a nearly empty PATH. The node baked into the definition is Homebrew's
`<prefix>/opt/node/bin/node` link rather than the versioned keg `execPath`
reports (`stableNodePath`): `brew upgrade` deletes the old keg, the running
collector survives on its open file, and the first time it stops launchd can
never spawn it again (`EX_CONFIG`) — the machine then drops off the fleet with
no error anywhere but `launchctl print`.

The definition carries the install shell's `USAGEFLEET_*` variables (`serviceEnv()`), with two
rules that keep a token with the store naming its server. A store the service would not find by
itself (the shell had `XDG_CONFIG_HOME`, the service does not) is pinned as `USAGEFLEET_CONFIG`.
A token from a `login --endpoint` server, or an agent-only one, is not baked at all: without its
store the service stops, where a baked token would report to the hosted server.

`uninstall` removes the agent/unit/task and its definition file (a plist left in `LaunchAgents`
starts again at the next login, and it holds the token), the guard hook, the pi guard extension, the jcode and pj
`pre_tool` entries and the agent plugin.

Linux without systemd as init (`/run/systemd/system` missing: Docker, WSL
without it) gets no unit: `login` prints the `watch` command to run instead,
and `status` reads `no autostart` rather than a stopped service.

## Self-update

`update.ts` reinstalls `@usagefleet/cli` from the public registry when a newer
version exists. When the install shell has a nonblank `GITHUB_TOKEN`,
`login` carries only a fast-check flag into the service environment. The npm
lookup is public at either interval.
`USAGEFLEET_UPDATE=0` opts out.

Upgrading *this* install, rather than some other copy, takes four steps that all
exist because a failure here is silent and permanent — the collector keeps
running, keeps reporting, and simply never leaves its version:

- **Node goes on the child's PATH.** The service PATH is launchd's
  `/usr/bin:/bin:/usr/sbin:/sbin`, and npm is a script starting
  `#!/usr/bin/env node`. Homebrew, nvm, fnm, volta and asdf all put node
  elsewhere, so without this npm exits 127 on every tick.
- **The owning manager runs the install.** `npm i -g` only ever writes to npm's
  own prefix, so a collector that bun or pnpm put on the machine needs that
  manager instead. The lockfile at the install root (parent of its
  `node_modules`) names it; npm leaves none, which is what makes it the default.
- **The manager is an absolute path, run from the home directory.** A bare `npm` is
  looked up on `PATH`, and on Windows in the working directory first, so a file named
  `npm.cmd` in a project folder would run as the user on every update tick.
  `managerBinary()` takes the manager beside the install or beside node, else from an
  absolute `PATH` entry, and gives up when there is none. The Windows helpers the
  service and the notifier start come from the system directory for the same reason
  (`windowsSystemTool()` in `os.ts`).
- **The install is verified.** A manager exits 0 for an install it wrote
  somewhere else, so the version is re-read off disk afterwards. Mismatch means
  two copies exist and the wrong one moved: log it and skip the restart, which
  would otherwise bounce the service onto the same old code every 6 hours.
- **Only the service is restarted.** `login` restarts the installed unit, so a
  `watch` it does not own (a container's command, a terminal) would run the old
  code until something killed it. After an install it exits 75 when it is not
  the service's pid (`isServiceProcess`), non-zero so `restart: on-failure`
  still brings it back.

**Every push to `main` publishes a new version** (`.github/workflows/release.yml`,
version = manifest major.minor + run number), so installed collectors pick up CLI
changes within ~6 hours. Treat `apps/cli` edits as shipping to user machines.

## Check a change

The pure pieces (parser, store, config, guard, hook, pi-hook, notifier, uploader,
service, claude-limits) are covered; keep new logic in that shape rather than inside
the loop.

- `bunx vitest run <name>` in `apps/cli`, where `<name>` is the file you changed.
- `bunx tsc --noEmit` in `apps/cli`: `release.yml` gates every publish on it.
- A new settings key: `bunx vitest run store` fails until `normalize()` carries it.
- The guard: `bunx vitest run guard` holds the fail-open cases. A change that can exit
  non-zero on a network or parse error breaks the invariant.
