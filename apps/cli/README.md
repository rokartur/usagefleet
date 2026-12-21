# @usagefleet/cli

The UsageFleet collector. It tails the local logs of your Claude agents and
reports usage to [usagefleet.com](https://usagefleet.com), where it's split
across your device groups. Read-only on the log files, zero runtime
dependencies, Node ≥ 20.

## Install

Get a device **token** from the [Fleet](https://usagefleet.com/fleet) page,
then, on that machine:

```bash
npm i -g @usagefleet/cli
usagefleet login --token-stdin
```

Paste the device token into the hidden prompt. For automation, pipe a single
line from your secret manager into the same command. Older scripts using a
positional token still work, but the token can appear in process listings
and shell history. Use two ASCII hyphens for options. If a chat app replaces
them with a dash, login stops before changing the stored server or token.
Check the destination with `usagefleet status`. Switching servers keeps the
file offsets, so previously uploaded records stay on the original server.

Same two commands on macOS, Linux and Windows (in PowerShell chain them with
`;` — 5.1 has no `&&`). `login` stores the token (the server checks it on the
first report, not at login), sets the collector to start with your session and
writes `~/.config/usagefleet/config.json` (mode `600`). The dashboard fills in
within a minute.

### Collect only from the agent CLI

Run `usagefleet login --token-stdin --only agent` for a new install or
`usagefleet login --only agent` to keep the current device token.
This removes UsageFleet's Claude Code, pi, jcode and pj hooks and keeps
the agent plugin enabled. Restart any separate foreground `watch` processes.

The collector reads only agent sessions and the Anthropic logins saved in
agent. This includes **all** such logins, so keep private ones out of agent.
Claude Code credentials, usage logs and limits stay private. Previously
uploaded data stays on the server.

Check the mode with `usagefleet status`. It survives updates and token
rotation. Run `usagefleet login --only all` to restore the usual sources.

### One machine, several Claude accounts

If you switch this machine between Claude accounts that belong to different
fleets (a work subscription and a personal one), run `login` once per account,
each time while signed into that account in Claude Code:

```bash
claude /login                    # sign into the work account
usagefleet login --token-stdin   # token from the work fleet
claude /login                    # sign into the personal account
usagefleet login --token-stdin   # token from your own fleet
```

`login` binds its token to the Claude account signed in at that moment, and
the collector reports each account's usage and limits with its own token. An
account without a binding uses the last token you logged in with. Without this,
whatever you do on the personal account lands in the work fleet and vanishes
from yours. `usagefleet status` shows which token the current account uses.

The collector reports to `usagefleet.com`. For a server you host yourself, name
it when you pair the device:

```bash
usagefleet login --token-stdin --endpoint https://usage.example.com
```

Only `login` sets the server, and no environment variable can change it: the
request carries your device token and a log of what this machine is working on.
A plain `login` keeps your server. To return to the hosted service, run
`usagefleet login --token-stdin --endpoint https://usagefleet.com`.
Changing servers takes the new server's device token in the same command and
forgets the per-account tokens kept for the old one: a token is only ever sent
to the server that issued it. Give the final origin directly. The collector
refuses redirects.

If `npm i -g` fails with EACCES your global prefix is root-owned: use a Node
version manager (nvm, fnm, volta) or `npm config set prefix ~/.local` with
`~/.local/bin` on your PATH. Don't install under `sudo` — the collector would
run as the wrong user.

## Commands

```bash
usagefleet status         # service health, last limits reading, resolved config
usagefleet run            # one scan: upload usage + report limits
usagefleet watch          # poll continuously (what the service runs)
usagefleet limits         # report ONLY your real 5h/weekly limit usage
usagefleet notify-test    # fire a sample desktop notification
usagefleet update         # check for an update and install it now
usagefleet config         # config file location + every env override
usagefleet login --token-stdin  # pair this device + (re)install the service, idempotent
usagefleet uninstall      # remove it
usagefleet completion zsh # print a shell completion script (zsh, fish)
```

`login` sets up completions for you, for each shell you actually use — zsh
gets `~/.zsh/completions/_usagefleet` plus an `fpath` block appended to
`.zshrc`, fish gets `~/.config/fish/completions/usagefleet.fish`. Restart the
shell once. `uninstall` removes both again, and self-update keeps them current.

`completion` stays for piping a script somewhere else yourself.

## What it collects

- **Token usage** — Claude Code (`~/.claude/projects/**/*.jsonl`), Claude
  Desktop agent-mode (Cowork) sessions, and the
  [pi](https://github.com/badlogic/pi-mono) agent (`~/.pi/agent/sessions`,
  `anthropic` and `claude-bridge` provider records only; other providers don't
  touch Claude limits), the jcode agent (`~/.jcode/sessions`) and its pj fork
  (`~/.pj/sessions`), and the agent CLI (`~/.agents/sessions`), Claude
  subscription turns only.
  A per-file byte offset in the config file means each line is sent once;
  rotation and truncation are handled and partial lines are never sent. Delivery
  is at-least-once — the server dedups on `uuid`.
- **Your real limit %** — the collector uses the Claude login already on the
  machine (subscription OAuth from `claude`: macOS login Keychain, elsewhere
  `<config dir>/.credentials.json`; falling back to `ANTHROPIC_API_KEY`) and
  reads the same 5h/weekly percentages Claude's own `/usage` screen shows —
  from the free OAuth usage endpoint for subscriptions, or a 1-token Messages
  ping for API keys. Credentials never leave the machine — only the percentages
  do. `usagefleet status` shows which login was found.

Uploaded per record or batch are token counts, model, session ID, hostname
and Git branch. Working directories, prompts and responses stay on the machine.

## Desktop notifications

The first time a window crosses a threshold you get a desktop notification —
once per threshold per window, re-armed when the window resets or usage falls
5 points under the last alert. Which thresholds is the alert **mode**:

| Mode | Alerts at (% of the window) |
|------|-----------------------------|
| `off` | never |
| `quiet` | 95, 100 |
| `standard` (default) | 80, 95 |
| `steady` | 50, 60, 70, 80, 90, 95, 100 |
| `critical` | 80, 90, 95, 96, 97, 98, 99, then every 0.1 (99.1, 99.2 … 99.9), 100 |

Pick one per device on the **Devices** page, or pin it on the machine with
`USAGEFLEET_NOTIFY_MODE=critical` / `"notifyMode": "critical"` in the config
file (the local value wins over the Devices page). macOS shows it from a small bundled UsageFleet app (allow it once when
macOS asks; a click opens the dashboard), Linux uses `notify-send` (falling back to
`kdialog --passivepopup`; install `libnotify-bin` if neither exists), Windows a
WinRT toast via `powershell.exe`.

`usagefleet notify-test` confirms it works and prints the thresholds in effect.
For a list of your own use `USAGEFLEET_NOTIFY_THRESHOLDS="50,80,99.5"` (it
replaces the mode's list), disable everything with `USAGEFLEET_NOTIFY=0`.
To also hear when a window that crossed a threshold resets, set
`USAGEFLEET_NOTIFY_RESET=1` or `"notifyReset": true`.

## Blocking prompts over the limit

A group can be set to **refuse new prompts** once it has burned its budget slice
(1/N of the account limit) for a window — a switch per window on the Groups
page, both off by default. Per-model limits (e.g. a model's weekly cap) follow
the switch of their window. Each device also has its own blocking toggle on the
Fleet page: switched off, that machine is never refused, whatever its group
says. Blocking is switched only on the dashboard: the device has no setting for
it. `usagefleet login` registers a Claude Code `UserPromptSubmit` hook in
`~/.claude/settings.json`, and the running collector restores it on every cycle
if it goes missing (it also drops a `disableAllHooks` there). Only `uninstall`
removes it:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "usagefleet guard" }] }
    ]
  }
}
```

The other harnesses on the machine get the same guard, each only when its home
already exists, with the same lifecycle (restored by the running collector, removed
by `uninstall`):

- **pi** (`~/.pi/agent`): an extension, `~/.pi/agent/extensions/usagefleet-guard.ts`,
  runs `usagefleet guard --harness pi` before every prompt.
- **jcode and pj** (`~/.jcode`, `~/.pj`): they have no prompt hook, so
  `usagefleet guard --harness jcode` goes into `pre_tool` under `[hooks]` in their
  `config.toml`. Over budget the model can still answer in text, but every tool
  call is refused. Your own `pre_tool` commands stay.
- **agent** (`~/.agents`): `agent plugin install usagefleet`, the bundled plugin,
  which asks the server about each session's account. A `disabled_plugins` entry
  for it is dropped.

Each harness asks about the Claude account it runs on, not Claude Code's: the
collector notes which account pi, jcode and pj are signed into every limits cycle.

If `USAGEFLEET_CONFIG` was set when you logged in, the installed hook carries
it (`usagefleet guard --config <path>`). That is what binds the hook to the right store, and so to the right
Anthropic account — see "Two Claude accounts on one machine" below.

With the hook installed but no device token (config deleted, token unset), `guard`
blocks every prompt until you run `usagefleet login` again, so removing the token
does not switch the guard off.

`guard` **fails open** everywhere else — server down, timeout (5s),
old server, 429 — because a tracker problem must never stop you working. In
Claude Code, pi and agent only whole prompts are blocked, never tool calls
mid-turn, so the current turn always finishes. Claude Desktop has no hook, so it
is never blocked.

## Configuration

`~/.config/usagefleet/config.json` (honours `XDG_CONFIG_HOME`) holds everything
the CLI persists: your settings plus two machine-managed sections, `state` (tail
offsets) and `notify` (which thresholds already fired). Delete it to start
clean. Re-running `login` merges, so rotating a token doesn't reset offsets.

Every knob is a top-level key in that file, and the matching env var overrides
it (`usagefleet config` prints this same table):

| File key | Env override | Meaning |
|----------|--------------|---------|
| `token` | `USAGEFLEET_TOKEN` | device token |
| `projectsDir` | `USAGEFLEET_PROJECTS` | override `~/.claude/projects` |
| `desktopDir` | `USAGEFLEET_DESKTOP` | override the Claude Desktop sessions dir; `off` to skip it |
| `piDir` | `USAGEFLEET_PI` | pi sessions dirs — string or array in the file, comma-separated in env; `off` to skip |
| `jcodeDir` | `USAGEFLEET_JCODE` | override the jcode sessions dir (`~/.jcode/sessions`); `off` to skip it |
| `pjDir` | `USAGEFLEET_PJ` | override the pj sessions dir (`~/.pj/sessions`); `off` to skip it |
| `agentDir` | `USAGEFLEET_AGENT` | override the agent CLI sessions dir (`~/.agents/sessions`); `off` to skip it |
| `interval` | `USAGEFLEET_INTERVAL` | watch poll seconds (default 15) |
| `limitsInterval` | `USAGEFLEET_LIMITS_INTERVAL` | seconds between limit reports (default 60; 300 on API keys, where each report costs a 1-token ping) |
| `notifications` | `USAGEFLEET_NOTIFY` | desktop notifications, on by default (`false`/`0` disables) |
| `notifyMode` | `USAGEFLEET_NOTIFY_MODE` | alert preset: `off`, `quiet`, `standard`, `steady`, `critical` (default: the Devices page value, else `standard`) |
| `notifyReset` | `USAGEFLEET_NOTIFY_RESET` | also notify when a window that crossed a threshold resets, off by default (`true`/`1` enables) |
| `notifyThresholds` | `USAGEFLEET_NOTIFY_THRESHOLDS` | utilization % that trigger an alert, replacing the mode's list — array in the file, comma list in env, one decimal kept |
| `batch` | `USAGEFLEET_BATCH` | records per upload (default 100, server caps at 1000) |
| `update` | `USAGEFLEET_UPDATE` | `false`/`0` turns the self-update check off |
| `updateInterval` | `USAGEFLEET_UPDATE_INTERVAL` | seconds between update checks (default `21600`, or `300` with `GITHUB_TOKEN`) |
| — | `USAGEFLEET_CONFIG` | override the config file path (env only — it locates the file) |
| — | `CLAUDE_CONFIG_DIR` | Claude Code's own knob: which login to watch (default `~/.claude`) |

When run as a service, `login` bakes every `USAGEFLEET_*` value currently set
(plus `ANTHROPIC_API_KEY` and `CLAUDE_CONFIG_DIR`) into the launchd/systemd
unit, written mode `600`. Self-hosted and agent-only services read the device
token from the same file as the server and scope. Agent-only services also
omit the Claude environment variables.

### Two Claude accounts on one machine

One collector watches one login. To report a second subscription from the same
machine, run a second collector against Claude Code's other config dir, with its
own device token and its own state:

```sh
CLAUDE_CONFIG_DIR=~/.claude-work \
  USAGEFLEET_CONFIG=~/.config/usagefleet/work.json \
  USAGEFLEET_PROJECTS=~/.claude-work/projects \
  usagefleet login --token-stdin
```

Each reports its own account, and the dashboard keeps their limits apart. The
prompt guard follows: because `USAGEFLEET_CONFIG` was set for this `login`, the
hook written into `~/.claude-work/settings.json` carries it, so that account's
guard reads that account's token and blocks against the right subscription. With
a relocated config dir the macOS Keychain is skipped on purpose: that item
belongs to the default login.

**Only one of them can run as the background service.** The launchd label,
systemd unit and Scheduled Task name are fixed, so the second `login` rewrites
the first one's service definition rather than adding a second. Run the extra
collector yourself with the same env — `... usagefleet watch`, under your own
unit or terminal — and keep `login` for the account you want supervised.

## Background service

`login` is idempotent and reload-safe: re-running it rewrites the service
definition and restarts it, so it doubles as the update step. It launches an
absolute `node` plus the installed package path, so an empty service PATH is
fine — but removing that Node version (`nvm uninstall`) stops the collector
until you re-run `usagefleet login` under the new one.

- **macOS** — a LaunchAgent (`~/Library/LaunchAgents`, RunAtLoad + KeepAlive),
  booted immediately. Logs in `~/Library/Logs/usagefleet/`. Plist is mode `600`:
  it can hold your device token.
- **Linux** — a `systemd --user` unit, plus `loginctl enable-linger $USER` so it
  survives logout. If `systemctl` can't be driven it prints the manual steps.
- **Linux without systemd** (a Docker container, WSL without it) — no service.
  Run `usagefleet watch` as the container's command or under your own
  supervisor, with a restart policy such as `restart: unless-stopped`.
- **Windows** — a Scheduled Task (`usagefleet`) starting at logon, restarting the
  collector 30s after a crash, running hidden through a `wscript` launcher in
  `%LOCALAPPDATA%\usagefleet` (which carries the env values set at install
  time). Log: `%LOCALAPPDATA%\usagefleet\usagefleet.log`. Inspect with
  `schtasks /query /tn usagefleet /v /fo list`.

> **macOS limits under the service.** Usage collection works headless. Reading
> the login Keychain for the real limit % may be denied to a non-interactive
> agent — the collector logs a clear hint. Either approve `/usr/bin/security`
> access to the `Claude Code-credentials` item once, or set `ANTHROPIC_API_KEY`
> before `usagefleet login` so limits use the API key.

## Updates

`watch` checks the npm registry at startup, then every 6 hours by default.
A nonblank `GITHUB_TOKEN` shortens the default to 5 minutes. To enable it for
an installed service, re-run `usagefleet login` with the variable exported.
The service definition stores only a flag. When an update is available, the collector runs `npm install -g @usagefleet/cli@<version>` and re-runs `login` to
restart the service on it. `usagefleet update` does the same on demand. npm is
resolved next to the running `node` or from absolute PATH entries. The
manager runs from your home directory so project settings cannot redirect
the update.

A `watch` that is not the installed service (a container's command, a
terminal) exits with code 75 after an update, so whatever runs it starts the
new version.

Every failure is a no-op — registry unreachable, non-semver version, npm
missing or exiting non-zero, local `dev` builds — and the service is only
restarted after npm reports success.

## From source

```bash
cd apps/cli
bun install
bun run src/index.ts status   # or: npm run build && node dist/index.js status
```
