# UsageFleet

One Anthropic subscription is used on many machines. UsageFleet reads Anthropic's own
utilization of that subscription and says which machines spent it.

## Language

Four words mean more than one thing in this project: account, limit, session, window.
Never write one of them bare.

### Who and what

**User**:
A sign-in to UsageFleet: an email or a username and a password. It owns **Devices**,
**Groups** and **Anthropic accounts**.
_Avoid_: account, customer, tenant

**Admin**:
A **User** whose email the server's environment names. Not a stored role.
_Avoid_: superuser, staff

**Anthropic account**:
One subscription that Anthropic meters on its own. A **User** can hold several, and one
**Device** can report several.
_Avoid_: account (bare), Claude account, subscription, org

**Unidentified account**:
The one bucket per **User** for readings and usage whose **Anthropic account** the
**Collector** could not name, such as an API-key setup.
_Avoid_: default account, null account

**Device**:
One install of the **Collector** on one machine, with one **Device token**.
_Avoid_: machine, host, client, agent

**Device token**:
The secret a **Device** sends with every request. Shown once when the **Device** is
created.
_Avoid_: API key, token (bare)

**Group**:
A named set of **Devices** of one **User**. The unit a percentage is split across and a
prompt is blocked for.
_Avoid_: team, bucket, workspace

**Watch-only group**:
A **Group** that is shown but holds no **Slice** and blocks no prompt.
_Avoid_: unbudgeted group, observer

**Fleet**:
All **Devices** of one **User**.

### The collector

**Collector**:
The `usagefleet` program on a **Device**. It sends **Segments** and **Readings**.
_Avoid_: CLI (for the running service), daemon, agent

**Harness**:
A coding tool whose logs the **Collector** reads: Claude Code, Claude Desktop, pi, jcode,
pj, the agent.
_Avoid_: client, tool, source (bare)

**Segment**:
One usage line a **Harness** wrote. A streamed reply writes several for one request, each
with a larger running total.
_Avoid_: event (for the unit that is summed), message, row

**Fold**:
To keep one **Segment** per request, the one with the largest total. Every sum is over
folded **Segments**.
_Avoid_: dedupe, merge, aggregate

**Guard**:
The hook a **Harness** runs before a prompt. It asks the server whether the **Device**'s
**Group** is blocked, and lets the prompt through when it gets no clear answer.
_Avoid_: blocker, limiter, hook (bare)

### Limits

**Anthropic limit**:
A cap Anthropic puts on an **Anthropic account** over a **Window**: the 5h one, the
weekly one, or one per model.
_Avoid_: limit (bare), quota, rate limit

**Device limit**:
The number of **Devices** an **Admin** allows a **User**. None by default.
_Avoid_: limit (bare), plan, seats, quota

**Rate limit**:
The server's own cap on how often one caller may send requests. Never Anthropic's.
_Avoid_: throttle, limit (bare)

**Window**:
One period of an **Anthropic limit**, from a reset to the next. Its boundaries are the
ones Anthropic reports, never computed from the clock.
_Avoid_: period, block, session, cycle

**5h window**:
The **Window** of the five-hour **Anthropic limit**. The code and the screen also call it
the session limit.
_Avoid_: session (bare), block

**Weekly window**:
The **Window** of the seven-day **Anthropic limit**.
_Avoid_: week (for the calendar week)

**Open window**:
The **Window** that contains now. Anthropic reports only this one.
_Avoid_: current window, active window

**Past window**:
A **Window** that has reset.
_Avoid_: closed window, history

**Early reset**:
A fall of the **Official percentage** inside an **Open window**, because Anthropic
emptied it before its time.

### Percentages

**Official percentage**:
How full an **Open window** is, as Anthropic says. UsageFleet reads it and never computes
it.
_Avoid_: utilization (in prose), usage, our percentage

**Reading**:
One report of the **Official percentages** of an **Anthropic account**, sent by a
**Collector**.
_Avoid_: sample, poll, limits post

**Change point**:
A **Reading** in which an **Official percentage** rose, or fell in an **Early reset**.
_Avoid_: sample, tick

**Rise**:
The increase of an **Official percentage** between two **Change points**.
_Avoid_: delta, jump

**Split**:
The **Official percentage** of one **Window** divided across **Groups**: each **Rise**
goes to the **Groups** that worked during it, by **Cost**.
_Avoid_: attribution, breakdown, allocation

**Share**:
The part of an **Official percentage** the **Split** gave one **Group**, in points of the
whole **Anthropic account**.
_Avoid_: slice, portion

**Slice**:
The percent of the limit one **Group** is entitled to, set by its owner: of one
**Anthropic account**, or of a pool's sum, where two accounts hold 200%. Only a **Group**
with a live **Device** on that account holds one.
_Avoid_: share, budget, slot, quota

**Group percentage**:
A **Group**'s **Share** read against its **Slice**: 100% means the **Slice** is spent,
and it goes past 100%.
_Avoid_: group usage

**Enforced blocking**:
An **Admin**'s pin on a **User**: every **Group** that is not watch-only blocks on both
**Windows** with an equal **Slice** (100% over their count), whatever the **User** set.
_Avoid_: forced mode, lock

### Cost

**Cost**:
An estimate in dollars of what folded **Segments** would cost at API prices. It is the
weight of the **Split**, never a bill.
_Avoid_: price, spend, bill

**List price**:
The public API price of a model. The fallback weight.

**Calibration**:
Weights fitted from one **Anthropic account**'s own **Rises** that replace **List
prices** in its **Split**, kept only when they predict held-out **Rises** better.
_Avoid_: tuning, model, fit (for the stored result)

**Billable tokens**:
Tokens without cache reads. For display only.
_Avoid_: tokens (bare, for a sum)

### Pool

**Pool**:
The **Anthropic accounts**, ChatGPT accounts and Grok accounts
that a **User** connected so the server can answer model requests with them.
_Avoid_: proxy, gateway, router

**Pooled account**:
An account in the **Pool**. The server holds its sign-in.
_Avoid_: connected account, provider account

**Provider**:
Whose models a **Pooled account** serves: Claude, Codex or Grok.
_Avoid_: vendor, backend

### Sign-in

**Sign-in session**:
A **User** signed in to the web app in one browser.
_Avoid_: session (bare), login

**Viewer**:
A **User** an admin pointed at their own account: its **Sign-in session** reads that
account's data and changes nothing.
_Avoid_: read-only user, guest, watch-only (that is a group)

**Harness session**:
One thread of prompts in a **Harness**, stored as one log.
_Avoid_: session (bare), conversation, chat
