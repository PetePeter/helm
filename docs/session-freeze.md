# Session Freeze & Prompt-Cache Staleness

A CLI's prompt cache expires a fixed time after its last prompt. Past that,
the next prompt re-reads the whole context at full price. Helm makes that
visible, stops nudging stale sessions, and finally freezes them so nothing
wakes one by accident.

## The cache timer (per CLI type)

A CLI type has **one** prompt-cache timer, `cacheExpireMinutes`: the minutes
after the last prompt at which its cache counts as expired. There is no early
warning tier. The tool editor (Context & cache) offers it as one control:

| Setting | Stored | Row fade | Keep-warm | Auto-freeze | Sent to phones |
|---|---|---|---|---|---|
| Default | key absent | over 60 min | ~10 s before 60 min | at 60 min | `cacheExpireMinutes: 60` |
| Custom N (N ≥ 1) | `cacheExpireMinutes: N` | over N min | ~10 s before N | at N | `N` |
| Off | `cacheExpireMinutes: 0` | never | disabled | never | `0` + `noPromptCache: true` |

Past the timer: red banner, then `AutoFreezer` freezes the session. Off is for
local models (ComfyUI tools start Off) or tools you do not want managed.
Mess reminders are not on this timer at all: they fire on a session stopping
with unread mail ([mess.md](mess.md#notifications)).

**Migration.** The old short cache (`cacheWarnMinutes`) and the
`noPromptCache` toggle were folded in on load (`normalizeToolConfig` in
`src/config/loader-helpers.ts`): the long value wins, `cacheWarnMinutes` is
dropped, and `noPromptCache: true` becomes `cacheExpireMinutes: 0`.

The operator never shows a cache banner either. The clock is `lastPromptAt` (`src/session/prompt-staleness.ts`). The hook
tracker restarts it on every context mutation: `UserPromptSubmit` (Mess pokes
included), `PreToolUse`/`PostToolUse` (subagent results arrive here too), `SessionStart` (start/resume/clear/compact) and `PreCompact`.

```mermaid
graph LR
    P[prompt] -->|0 min| F[fresh: tinted row, fades over the cache timer]
    F -->|cache timer| X[expired: red banner, then auto-frozen:<br/>hatched, blue banner, overlay]
    X -->|user ❄ / Unfreeze / MCP session_set_frozen| P
```

## What counts as a prompt

- `UserPromptSubmit` hook — except a prompt starting `[HELM_MESS]`: a Mess
  poke is Helm talking, and counting it would keep a stale session from ever expiring.
- Enter typed on the desktop (CLIs without hooks), unless the session is frozen.
- A delivered `session_send_text` — the sender's message re-arms the recipient.
- Thawing — so an auto-frozen session does not refreeze on the next tick.

## Freeze

`SessionInfo.frozen` (persisted). Enforced at two choke points so no path is
missed:

- **`PtyManager.write`** drops every non-scroll write — desktop keys, hook
  output, Mess pokes, handover pastes. Mouse scroll still passes: reading is
  not input.
- **`deliverPromptSequenceToSession`** and **`sendTextToSession`** throw
  `Session "…" is frozen`, so programmatic senders (MCP, schedules, chat) get
  an error instead of a silent drop.

`LoopDriver` never Stop-blocks a frozen session (a block is a new prompt), and
`MessNotifier` skips it (frozen is the one condition both agree on). The operator is never auto-frozen. Neither is a factory member (`factoryId` set): frozen refuses all stdin, so a worker's report would never reach its SM and the factory would stall; the exemption is logged once at debug level.

Ways to thaw: the row's ⋮ menu (or right-click the frozen terminal) →
Unfreeze, the Unfreeze button on the terminal overlay, or MCP
`session_set_frozen` from another session. A frozen session's menu offers only
what works without typing into it — Unfreeze, Quick Compact, Clone, Switch CLI —
and Quick Compact thaws it first, since it must type `/clear`.

## Scheduled tasks and frozen sessions

A direct-mode task picks what its run does when the target is frozen
(`onFrozen`, scheduler form "If the session is frozen"):

```mermaid
graph LR
    R[Run fires] --> F{target frozen?}
    F -->|no| D[deliver prompt]
    F -->|skip · default| S[history 'skipped'<br/>schedule continues]
    F -->|unfreeze| U[thaw → deliver into<br/>full uncached context]
    F -->|quickCompact| Q[Quick Compact with the<br/>prompt as its handover]
```

`skip` is the default because the freeze is a cost guard: a timer is no
reason to break it. `quickCompact` pays the cold cache on a stripped context
instead of the full one. Any failed run of an interval or cron task keeps its
schedule, and the error stays on the task until the next run. Only a one-shot
task ends as `failed`. `scheduler_update` revives a failed task (a one-shot
needs a future `scheduledTime`) and reports "not found" only for an unknown
id.

`scheduler_create`/`scheduler_update` return `warnings` for a direct task.
If the next run lands past the target's freeze point (`cacheExpireMinutes`),
the warning asks the target to write a handover note and `session_quick_compact`
before it goes idle. If `onFrozen` is `unfreeze` and the target's context is
amber or red, the warning suggests `quickCompact`. The warnings only advise,
and the task is saved either way. They are checked when the task is set, not
when it runs.

## Keep warm

The row's ⋮ → **Keep cache warm** sets `SessionInfo.keepWarm` (persisted) until
it is switched off — no time limit. `KeepWarmer` then sends a ping **10 s before its cache timer
lapses** (`cacheExpireMinutes` − 10 s; 59:50 for the 60 min default; never when Off), so the next real prompt
still hits the cheap cache. Each ping costs one short turn, which is why it is
opt-in. A legacy `keepWarmUntil` window in `sessions.yaml` loads as on. While it is on, AutoFreezer leaves the session
alone.

Keep-warm is offered to **hooked** sessions only (the menu item is disabled and
`session_set_keep_warm` refuses otherwise). Their hooks restart the cache clock
(`lastPromptAt`) on every real cache touch — prompt submit, tool start and
finish, session start, compaction; not Stop — and Helm stamps nothing for them
itself. So a due clock means nothing touched the cache. The ping waits only
while the dot is green — a hook fired within 10 min, so a long tool or thinking
is still running and a ping would only queue behind it — and goes once it
turns blue. Frozen sessions get none. A CLI switch to a hookless type clears
keep-warm. The ping does not stamp the clock
either: its UserPromptSubmit hook does. A ping that never landed (unsent in the
composer, delivery failed) is resent every 60 s until a hook answers, instead
of passing silently as a full-price miss.

The ping's words are the CLI type's `keepWarmPrompt` (sequence syntax), set in
the CLI type editor as **Heartbeat text**. Blank uses the default: a heartbeat
note, a one-time reminder to suggest Quick Compact once the context level is amber or
red, a nudge to re-read (or create) the manifesto artifact, and a suggestion to check in-flight worker sessions. Only the words are stored. The
wrapper is added when the ping is sent (`buildKeepWarmPrompt` in
`src/session/keep-warm-prompt.ts`), so every ping is
`[HEARTBEAT_START] <text>[HEARTBEAT_END]` on one line. There is no leading
`{Esc}`: it would interrupt a working CLI, and a half-typed draft is allowed to
get the ping appended — the markers still bound it. That is what lets
Quick Compact drop any ping whole, whatever it says: the strip keys on the
markers, never on the text. Markers typed into the text are removed. A factory or sequence manager's ping
also carries `KEEP_WARM_MANAGER_TEXT` whatever the CLI's text: check the team with
`factory_status`, land finished work, start the next startable plan, unblock members.
MCP clients can toggle the same persisted state with `session_set_keep_warm`;
the desktop row and Android session sheet read the same status.

```mermaid
graph LR
    P[last cache touch<br/>hook-stamped] -->|cacheExpireMinutes − 10 s| K{keep-warm on?}
    K -->|no / frozen / hookless / green| X[nothing]
    K -->|yes| W[wrap keepWarmPrompt in heartbeat markers] --> S[send]
    S -->|UserPromptSubmit hook| P
    S -->|no hook within 60 s| W
```

### Factory managers sleep

A factory manager (FM or SM: `factoryId` set and the managers role) that hands work
out and waits would otherwise be pinged forever. `KeepWarmer` counts its pings in a row:
after each ping (or compact) the first settled cache-clock value is that action's
**mark**; the clock moving past the mark is real input (user, session or MCP prompt) or
real work, which resets the count. At the due moment after
`MANAGER_SLEEP_AFTER_PINGS` (3) idle pings it sends Esc, checks the session is not
green (busy → skip, retry on the 60 s ping gap, no sleep), then runs Helm's quick
compact with a handover naming its role and factory and telling it to re-read
`factory_status` when woken. The session is then **asleep**: no pings, not frozen,
messages still land. The compact's own reload sets a fresh mark, so it is not a wake;
anything moving the clock past it wakes the session and pings resume. A failed compact
is logged at warn and the session stays awake. Asleep is runtime only (cleared on
close, keep-warm off, or restart). Workers and non-factory sessions never sleep.
Logs: each idle ping's count, each sleep (session, factory, why), each wake (the clock
move that woke it).

## Row status icons

The ⋮ menu replaced the row's lock / freeze / eye / rename buttons. What they
used to show is one small icon on the row's first line: ❄️ frozen, 🔒 locked,
🕒 scheduled task, ⏰ keep-warm, **most important only** (in that order). The
row tooltip lists every one that applies — a row with four icons was noise
long before it was informative. The phone still shows every icon on its
session rows and after the name in the open session's header. The cache banner
is drawn both above and below the terminal, where the eyes are while typing.

## On the phone

`session_list` carries `frozen`, `lastPromptAtEpochMs` and the CLI type's
resolved `cacheExpireMinutes` (0 = Off), plus `cacheWarnMinutes` (equal to it)
and `noPromptCache` (when Off) for phone builds that predate the one timer; the
key names are pinned by a contract test in `tests/helm-session-service.test.ts`.
The Android chat shows the same red / blue banner above the thread (with Unfreeze when frozen),
and rows show the 🔒 ❄️ ⏰ icons (all of them, unlike the desktop's single icon) (`locked`,
`keepWarm` ride the summary too). A message refused because the session is frozen
settles as `Delivery.Frozen` — matched on the desktop's "is frozen" wording —
with an **Unfreeze & send** action that calls `session_set_frozen` and resends.
The long-press session sheet offers the same keep-warm on/off control as the
desktop row and calls `session_set_keep_warm` through the phone's tool gate.
The phone's clock may disagree with the desktop's, so its banner is advisory;
the desktop owns the actual freeze.
