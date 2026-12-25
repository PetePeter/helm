# Embedded Terminal Architecture

All CLIs run inside the Electron app as embedded PTY terminals. No external windows.

## Stack

node-pty (PTY process management, cmd.exe on Windows) + xterm.js (terminal rendering)

## Data Flow

```
Gamepad Button Press / Keyboard Input
  → D-pad/stick: navigate sessions (auto-select terminal)
  → Keyboard: routes to active terminal (PTY stdin)
  → Ctrl+V: paste-handler intercepts → clipboard text → ptyWrite() (any DOM focus)
  → Ctrl+G: jump to the session's Draft pane (compose there; Send → PTY)
  → Non-nav buttons: configurable bindings (the tool's binding profile)

Modal keyboard capture:
  When a blocking modal is visible (context-menu, close-confirm,
  quick-spawn), ALL keyboard input is captured by the modal and blocked from
  reaching the terminal. modal-base.ts selection mode uses capture-phase
  stopPropagation to prevent xterm.js listeners from receiving keys.
  Tab/Shift+Tab cycles buttons within selection-mode modals (alongside arrow keys).
  paste-handler.ts and main.ts independently check `.modal-overlay.modal--visible`
  to skip Ctrl+V relay and Ctrl+Tab switching.

Right-click paste prevention:
  Capture-phase mousedown listener on terminal elements blocks right-click
  (button 2) via stopPropagation(), preventing xterm.js from processing it
  as a paste action. Applied in both createTerminal() and adoptTerminal().

Input Routing (voice + keyboard bindings):
  Active terminal + target = 'terminal' → keyToPtyEscape() → ptyWrite() (PTY opt-in)
  No active terminal OR target ≠ 'terminal' → robotjs (OS-level key simulation, default)
  Hold mode (PTY path): escape sequence sent once on press (no key-up in PTY)
  Hold mode (OS path): keyboardComboDown() on press, keyboardComboUp() on release

PTY Data Flow:
  Main Process                           Renderer Process
  ┌─────────────┐   IPC: pty:data       ┌──────────────────┐
  │ PtyManager   │ ────────────────────→ │ TerminalManager   │
  │ (node-pty)   │                       │  → TerminalView   │
  │              │ ←──────────────────── │    (mouse guard)  │
  └─────────────┘   IPC: pty:write       │  → xterm.js       │
                     IPC: pty:scrollInput │                    │
                     ↑                    │                    │
  voice/paste ───────┘                    │                    │
  StateDetector  ←── PTY stdout ──────── └──────────────────┘
               ←── PTY stdin (markActive)┌──────────────────┐
                                         │ [●Claude][●Copilot]│
  PipelineQueue  ←── state changes       └──────────────────┘
```

## Session removal reaches the renderer twice over

A row leaves the Session List on `pty:exit` or on `session:removed`, whichever
comes first; both run the same idempotent cleanup. The second exists because
`pty:exit` is only routed for sessions main still owns: an MCP `session_close`
removes the session before its PTY's exit lands, so that exit is dropped and
`session:removed` is the only signal.

### Main's list decides which sessions exist

Pushes only make the window look again; they can arrive late, even after the
session they announce has closed. `TerminalManager.hydrateFromStore()` therefore
treats main's list as the set of sessions: an id main does not list is dropped, with
its terminal view. An open view proves nothing. Exempt is only a session whose
`pty:spawn` call is still running, because main cannot list it yet.

List answers can also overtake each other. An answer is ignored when a later request
was already answered, and asked for again when a session joined or left the window
after the request. A failed load keeps the known sessions.

## Scaling with many sessions

Per-session work must not grow with the total session count. Four rules keep it bounded:

```mermaid
graph LR
    PTY[pty:data] -->|visible| XV[xterm write]
    PTY -->|hidden| Q[HiddenOutputQueue<br/>capped per session]
    Q -->|switchTo / getTerminalLines| XV
    PTY -->|terminal query DSR/DA/OSC ?| XV
    UPD[session:updated] -->|50ms keyed batch| ROWS[state.sessions rows]
    UPD2[updateSession] -->|1s coalesce| YAML[sessions.yaml]
```

- **Hidden terminals don't parse output.** It queues in `renderer/terminal/hidden-output-queue.ts` and is written when the terminal is shown. The exception is terminal queries: a CLI waiting on a cursor-position or device-attributes reply would hang, so those chunks reach xterm immediately. MCP reads use main-process buffers and are unaffected. A [grid window](grid-window.md) keeps its own xterm per session and queues output for tiles that are off-screen the same way.
- **Session saves are coalesced.** `updateSession` writes `sessions.yaml` at most once per `PERSIST_COALESCE_MS`. Add/remove write straight away, and IPC cleanup flushes on quit.
- **The session list survives a power cut.** Each save is flushed to the disk before it replaces `sessions.yaml`, and the replaced file stays as `sessions.yaml.bak`. A damaged list is moved to `sessions.yaml.corrupt-<time>` and the backup is restored; a missing one is restored from the backup too. The backup can be one save behind, so such a start counts as incomplete: plan claims are kept and the clean-up of orphaned artifacts, drafts, to-dos and memories is skipped.
- **Renderer row updates are batched.** `session:updated` row replacements apply once per 50ms window (`renderer/utils/keyed-batcher.ts`), so the session list re-sorts once per window instead of once per event. A timer is used rather than rAF so updates still land while the window is minimised.
- **The sub-agent sweep skips quiet sessions.** On its 60s timer it reads only sessions with output since their last sweep. Frozen sessions are skipped.

## Activity Dots

Session cards use activity-based coloring (turn activity):

- 🟢 active (green `#44cc44`)
- 🔵 inactive (blue `#4488ff`)
- ⚪ idle (grey `#555555`)

What drives them depends on whether the session is **hooked** (`SessionInfo.hooked`: its CLI type's hooks are installed, resolved from disk at every spawn and CLI switch, or proven by any hook event):

| | Hookless | Hooked |
|---|---|---|
| Green | PTY input, or output during an armed turn | a cache-touching hook: SessionStart, UserPromptSubmit, Pre/PostToolUse, PreCompact |
| Blue | 10 s of PTY silence | Stop / StopFailure at once, or 10 min with no hook (Esc interrupt, crash) |
| Grey | 5 min of PTY silence | 5 min after blue |

A hooked session ignores PTY input and output for the dot: typing is not a submitted prompt, and a stray keystroke or Esc must not hold it green. Every level change is logged with its cause (`[StateDetector] <id> idle → active (hook PreToolUse, hooked)`).

### Context ring

The dot sits inside a ring that shows how full the session's context is. The ring is a second, independent signal: the dot is activity (invariant 8), the ring is tokens against the same limits the alerts use (`src/session/context-limits.ts`, amber 75% / red 90% of the window by default, or the CLI type's manual counts).

```mermaid
flowchart LR
    L[Limits: auto 75/90 or CLI type manual] --> R[contextRing]
    T[Tokens] --> R
    R --> F[fill 0..1 · amberAt · redAt=0.9 · level · overflow]
    F --> D[Desktop ContextRing.vue]
    F --> A[Android ContextRing]
```

- Red always sits at 90% of the circle; the circle is `red / 0.9`, so with auto limits the circle is exactly the window and with manual limits amber lands at its relative position.
- Fill is capped at the circle. Past it (`overflow`) the ring heartbeats; with reduced motion it holds a static halo.
- No limits (no window, no manual counts) draws the plain dot in the same footprint.
- Desktop: hovering the ring (session card or a group-header dot) shows the context graph. Android: tapping the open-session ring shows the same graph.
- `tests/session/context-limits.test.ts` and `ContextRingTest.kt` assert the same vectors, so the two never draw a different ring for one reading.

User input reaches `StateDetector.markActive(sessionId)` through `PtyManager.write`, so a hookless dot responds before the shell echoes it. System deliveries use the `system` write intent and do not make the dot green. In a hookless session a user turn arms output-based activity, and fallback idle ends that turn. Output outside an armed turn, including overnight TUI repaints, does not promote the dot. A hooked session takes its dot from hook events alone.

```mermaid
flowchart TD
    U[User-origin prompt or terminal input] --> A[Arm fallback turn]
    S[Watchdog · scheduler · keep-warm] --> N[No turn armed]
    O[PTY input or output] --> F{Hooked?}
    F -->|no| T{Turn armed?}
    T -->|yes| G[Active dot]
    T -->|no| I[Ignore activity promotion]
    F -->|yes| I
    W[Hook: SessionStart · UserPromptSubmit · Pre/PostToolUse · PreCompact] --> G
    E[Hook Stop or StopFailure] --> X[Inactive dot]
    H[Hooked: 10 min with no hook] --> X
    D[Fallback idle] --> Y[Idle dot and disarm]
```

`markActive()` updates activity timers. Nothing is parsed from PTY text. Scroll input uses a distinct path: `pty:scrollInput` writes with a scroll origin and never calls `markActive()`. Resize uses an analogous path: `pty:resize` IPC handler calls `StateDetector.markResizing(sessionId)`, which suppresses activity promotion for 1s to prevent false green dots when tab switches or grid moves trigger resize → CLI redraws → output. Output inside that window is never promoted afterwards either: a repaint we caused is not activity. Terminal switching uses: `pty:markSwitching` IPC (called by TerminalManager before fit()) routes to `markResizing()` to suppress false activity promotion during Ctrl+Tab switching. Session restore uses: `markRestored(sessionId)` sets a 3s grace period that prevents shell startup output from promoting restored sessions to green — ensures restored sessions start as grey (idle) dots.

Session cards also display an elapsed timer showing time since last CLI output (e.g. "just now", "5s", "2m"). `formatElapsed()` helper in `sessions.ts`, driven by `lastOutputAt` piggybacked on the `pty:activity-change` event, refreshed every 10s and on each activity-change.

Colors centralized in `renderer/state-colors.ts` via `getActivityColor()`.

## Terminal Hand-Over

When the active terminal goes away — closed (`detachTerminal`), moved into a grid window, or killed by a failed
spawn / PTY exit (`destroyTerminal`) — another session takes the active slot. That successor is
chosen from the **sidebar's visible order**, never from terminal creation order.

The visible order comes from `getOrderedSessionIds()` (`renderer/utils/session-shortcut-map.ts`),
the same navList-derived list behind Ctrl+Tab and Ctrl+N. Sessions in a collapsed group are absent
from navList by construction; hidden and in-grid sessions are filtered out explicitly. A session
you cannot see therefore can never be auto-selected.

```mermaid
graph TD
    X[Active terminal removed] --> E{Any terminals left?}
    E -->|no| ON[onEmpty → clear active session]
    E -->|yes| P{visibleOrderProvider set?}
    P -->|no — child window| FIRST[First by creation order]
    P -->|yes| S[resolveSuccessorSessionId]
    S --> N{Visible survivor?}
    N -->|yes| SW[switchTo next in visible order,<br/>wrapping to first if it was last]
    N -->|no — all collapsed| DES[onSwitch null → deselect]
```

`onEmpty` means *no terminals at all*. Terminals that exist but are all hidden take the deselect
branch instead: the pane blanks rather than silently activating an invisible session. The teardown
runs before `refreshSessions()`, so navList still holds the departing session — that position is
what makes "the next one down the list" resolvable rather than restarting from the top.

## A terminal shown in the plan editor

The plan's conversation (Terminal tab) shows the picked session's terminal. It is the same xterm, moved, never a
second one: two views would fight over the one PTY size and both answer the CLI's queries.

```mermaid
stateDiagram-v2
    Pane: Terminal pane
    Plan: Plan editor (guest place)
    Pane --> Plan: showElsewhere(session, host)
    Plan --> Pane: release — tab, other pick, editor closed, moved to a grid
```

- `TerminalManager.showElsewhere()` holds one guest place. The guest is drawn live like the active terminal and the PTY takes the plan column's size.
- On release it gets its former size back, or a fresh fit when the pane changed size meanwhile. Scrollback never moves out of the xterm.
- `TerminalPane.vue` with a `sessionId` is that view; `useGuestTerminal` borrows and gives back. A session in a grid window shows the usual placeholder.
- While the plan editor is open no terminal behind it takes the keyboard. Otherwise, when the active session closes, its successor would receive what the user is typing.
- The open editor blocks the terminal keys, so `useTerminalKeys({ host })` serves Esc (with its protection) and Ctrl+V for the terminal inside it. Gamepad B steps out of the terminal first.
- The planner's own window holds no terminals (main routes a PTY to the main window or a grid) and says so.

## Delivery & Recovery

Programmatic text (inter-session sends, scheduled tasks) is written to the
PTY in two parts: the text, then the submit suffix. They are never coalesced.

**One transaction per session.** Delivery is not a single write — it is nudge → payload → settle →
submit, and any interleaving of two of those corrupts both messages. `DeliveryLock`
(`src/session/delivery-lock.ts`) serializes the whole sequence per session.
`deliverPromptSequenceToSession` is the gate for the senders that deliver in this shape —
scheduled tasks, inter-session sends, MCP, and spawn-time context prompts. It is not a universal
choke point: pattern-matcher send-text and the configured startup prompt sequence bypass the gate,
and renderer-origin delivery (below) runs outside it entirely. Locking the write alone would not have
been enough: two senders could each nudge before either wrote, landing one message's resize between
the other's payload and its submit.

```mermaid
sequenceDiagram
    participant S as Scheduled task
    participant I as Inter-session
    participant L as DeliveryLock (s1)
    participant P as PTY (s1)

    S->>L: run(s1, transaction)
    I->>L: run(s1, transaction)
    Note over L: same session — the second sender queues
    L->>P: resize 120x29 / 120x30 (nudge)
    L->>P: write payload A
    Note over L,P: settle SUBMIT_SETTLE_DELAY_MS
    L->>P: write submit A
    Note over L: A's transaction ends, gate released
    L->>P: resize 120x29 / 120x30 (nudge)
    L->>P: write payload B
    Note over L,P: settle
    L->>P: write submit B
```

Two things stay deliberately **outside** the gate, and both are load-bearing:

- `PtyManager.write`, so the user's own keystrokes never queue behind a bulk delivery.
- The delivery-verification polling window, which runs for seconds. Recovery re-sends re-acquire the
  gate as a *fresh* acquisition; if verification held it, a resend would wait on a gate its own
  caller still held and deadlock immediately. This is why "recovery must reacquire" and "do not hold
  the lock across verification" are not in tension — do not "simplify" it by pulling verification in.

The lock is per session, not global: delivering to one session never holds up another. Release is
structural rather than `try`/`finally` — each queued task chains off a predecessor whose rejection
has already been swallowed, so a thrown transaction can neither wedge the session nor leak its error
into the next caller.

**On the resize race.** `nudgeResize` stays fire-and-forget. The hypothesis that writing during the
post-SIGWINCH repaint loses bytes was never reproduced: terminals buffer stdin while painting, and
the head-loss that motivated it turned out to be unframed multi-line submission, fixed by bracketed
paste. A quiescence wait keyed to `lastOutputAt` was considered and rejected — `TerminalOutputBuffer`
stamps that field on *every* output chunk, so a mid-generation recipient never goes quiet and the
wait would burn its full budget on the common case, degrading into the fixed sleep it was meant to
replace. The readiness budget below already waits on a specific signal in the case that matters.

**Why the gap matters.** Ink-based full-screen TUIs (Copilot CLI) ingest a paste asynchronously and
only honour Enter once the composer has re-rendered. An Enter that lands mid-paste is swallowed, and
the message sits on the prompt looking sent but never running. `SUBMIT_SETTLE_DELAY_MS`
(`src/session/delivery-context.ts`) is the shared pause both halves of the pipeline wait before
submitting — the main-process sequence executor and the renderer paste path.

**Who writes the bytes.** There is one programmatic delivery path: `PtyManager.deliverText` writes
to the PTY in the main process. The bytes used to travel main → IPC → renderer → IPC → main and be
written by the class they started in, purely to borrow the renderer's DEC 2004 bit and to honour a
`pasteMode` setting offering four alternatives to a plain PTY write — per-character pacing, robotjs
typing, clipboard focus. Nothing ever configured them. `BracketedPasteTracker` supplies the mode bit
and the setting is gone, so the round trip went with it, taking its request timeout, its raw fallback
and its duplicate-write ambiguity.

Renderer-origin delivery is a separate concern that shares a file: `deliverBulkText` in
`renderer/paste-handler.ts` serves the user's Ctrl+V, the prompt editor, gamepad bindings and
sequence delivery. It makes the same framing decision against its own xterm view. Its
payload → settle → suffix writes go through raw `pty:write` and do not hold the main-process
`DeliveryLock`, so a renderer paste can still interleave with a gated delivery — a known gap,
accepted because the overlap window is a single settle delay.

**Framing.** Multi-line text is wrapped in DEC 2004 bracketed-paste markers so a TUI line editor
takes the whole block as one paste instead of reading every embedded newline as Enter and submitting
line-by-line — which left the recipient only the final fragment. The decision depends solely on
whether the CLI announced the mode, never on the delivery context. `BracketedPasteTracker` is the
main process's source of truth: it scans PTY output for `ESC[?2004h` / `ESC[?2004l`, so it sees the
announcement at least as early as xterm.js does and works for a session that was never rendered.
The renderer path (manual Ctrl+V, the prompt editor, gamepad bindings) reads the same state off its
xterm view.

`buildPastePayload` (`src/session/delivery-context.ts`) is shared by both so they cannot drift. A CLI
that never announces the mode — `cmd.exe` — gets raw bytes, because there line-by-line execution is
exactly what pasting a block of commands should do.

The tracker scans incrementally: node-pty splits output arbitrarily, so `ESC[?2004h` can arrive as
`ESC[?20` then `04h`. It carries a bounded tail of the previous chunk (one byte short of a full
sequence, so no transition is counted twice) and takes the last transition it sees.

**Readiness budget.** A freshly spawned CLI turns DEC 2004 on a beat *after* its first prompt
renders, and initial prompts and context deliveries land in exactly that window. Multi-line text
aimed at a session whose mode is still off waits up to `BRACKETED_PASTE_READY_BUDGET_MS`
(`src/session/delivery-context.ts`, shared with the renderer) for the announcement before conceding
and writing raw. The wait aborts as soon as the PTY exits, and single-line text never spends it —
there is no embedded newline to protect. A CLI that never announces the mode pays the full budget;
that is the accepted cost of not silently losing the head of a message to a fresh session.

**Activity marking.** `PtyManager.write` marks the session active, not the `pty:write` IPC handler.
Bytes that originate in main — MCP, pattern-matcher send-text — must move the dots too
(invariant 8). Scroll writes pass `'scroll'` and are exempt: a scrollback redraw is not new work.
The IPC handler keeps only the user-origin concerns, the `interactionChannel`
switch and the `onPtyInput` hook. What a terminal sends by itself (focus and mouse reports, query
answers; `isTerminalReport`) does not switch the channel.

**Verification.** After delivery, `verifyDeliveryAfterDelay` polls the terminal tail's `lastOutputAt`.
One advance means the CLI emitted something (usually the echo); a second advance means it moved past
the echo and is generating. TUIs draw input inside ANSI boxes, so substring matching is unreliable —
timestamps are not.

**Open choice prompts.** An Enter at a permission or choice prompt takes the marked option, often
"Yes". So every delivery reads the screen before every write (`findOpenPrompt`, via
`src/session/choice-prompt-hold.ts`) and waits while a prompt is open. It holds the session's
delivery lock meanwhile. The check is the default of `deliverPromptSequenceToSession`: a caller that says
nothing waits 10 min and then gets an error with the reason. Only three kinds name themselves free: keys chosen
on purpose (`explicitKeys`, for `session_send_input`), a stop action of keys only (`stopAction`) and the phone's
terminal (`directTerminal`). A keys-only stop action gets no implied Enter, which a prompt left open would take as
its answer. Keys that may go to an open prompt (a chip or gamepad binding of keys only, `session_send_input`) get no implied
Enter there either: `executeSequenceString` asks `isPromptOpen` before each key and right before that Enter, and one
"open" is enough, as the keys may have closed the prompt. A written `{Enter}` always goes out, and without a prompt
the implied one still does. The renderer asks over `pty:isPromptOpen`; if that call fails, no Enter is added.
`choicePrompt` sets another limit; a caller that others wait for sets a short one.
A caller's own `guard` is asked first, so it can refuse at once, and again after a wait.
Recovery never presses Enter at an open prompt. Nor does the second Enter for a busy Codex, which is also left out
when the Enter before it went to a prompt, as the next one may be open by then. How long a delivery waits depends on who sent it:

| Sender | Waits | What the sender sees |
|---|---|---|
| The user, desktop Chat | 10 min | The bubble stays "sending", then sent, or failed with the reason |
| The user, phone | 10 min | The call is answered after 10 s with `deliveryStatus: 'held-for-prompt'`, shown as Sent |
| Another session | 10 s, also when queued behind a waiting message | An error: not delivered, send it again later |
| Helm's own notices (factory, ComfyUI result, walkthrough intake) | 10 min | The caller is answered at once; a drop is logged |
| Scheduled task into a session | 10 min | The run is "failed" with the reason in its history; a repeating task goes on |
| Handover note | 10 min | The terminal lock opens so the user can answer; then "Handover lost" |
| Start-up rename and init items | 10 min, then the rest is skipped | A log line; the first prompt still gets its own try |
| First prompt of a new session | 10 min | The session that created it gets a message, else the user a notification |
| MQTT trigger | 10 min | The user gets a notification, at most one per rule in 10 min |
| Resume of a `wait-until` pattern rule | 10 min | The user gets a notification |
| `send-text` pattern rule | Never: often written to answer a prompt | - |
| Draft sent to the terminal, plan apply, chip with text | Not at all | A notice with the reason; the draft keeps its text, the plan is not applied |
| The user's typing and paste, gamepad bindings, chips of keys only | Never: they may be the answer | - |
| Clear and export commands, the note after a clear, system reminders, voice to the operator | 10 s | An error to the caller |
| Queued compact, and the clear a quick compact queued | 10 min | The caller was answered "queued"; the user gets a "Compact given up" notification |
| Quick compact | Not at all | An error before its first Esc; the session is left as it was. The compact of a factory role is one too |
| The Esc of a queued compact or a handover note that never finds a lull | Not at all | A log line |
| Keep-warm ping, and the Esc that puts an idle factory manager to sleep | Not at all | One log line per prompt; tried again in the next round, 10 s later. A skipped ping is not counted as an idle one |
| The Esc of the ETA overrun | Not at all | One log line per prompt; the next sweep tries again. If the prompt opens after a stop went through, the stop is not repeated and the nudge is dropped with a log line |
| Broadcast, plan chat, note pool | Not at all | Their own guard refuses |

A handover note belongs to its clear or compact command (`HandoverDelivery.armFor`): it is held from the start, so
other messages queue behind it, but its clocks start only once the command is submitted. While the command waits
at a prompt the terminal lock is open, and it closes again right before Helm types. A command that is given up takes its note with it, so the note never lands
in the old context. A quick compact reads the screen when it is called and again right before its first Esc.

The renderer asks for the check per write: `refuseAtPrompt` on `pty:write`, set by a sender that passes `checked`
(`renderer/checked-send.ts`). It costs one screen read per write. A refused write throws `SendRefusedError`.
Rename and init items use the same `ChoicePromptHold` in their guard (`session-reload-prompt.ts`), since they
hold the delivery lock themselves. A notice about lost text gives the reason, never the text.

When the CLI quits at the prompt, the waiting message and everything queued behind it are dropped, and
later messages too until a CLI is up again: only the bare shell is left. A CLI that quits turns paste mode
off; one that is killed or crashes cannot. So after a wait, and for messages that follow a dropped one, Helm also
asks the operating system whether the shell still has a child process (`PtyManager.isShellBare`, a process
snapshot of about 1.5 s, never on the normal path). A snapshot that fails or takes over 5 s is
taken once more. When both fail, as can happen under heavy CPU load, paste mode alone decides and the message is
delivered, also into the shell of a killed CLI. A user message that is given
up or dropped is posted once to the session's chat with its full text. A session message that waited behind a handover was already answered, so it waits
10 min too. If a message or input held behind a handover is dropped, the session that sent it gets one notice from Helm
with the recipient, the reason and the start of the text; a dropped notice is only logged. When the prompt opens between the text and its Enter, and stays open to the limit, the text
is left in the input box and the error says so. API tools are not checked: they ask nothing on screen.

**Shown as waiting.** `ChoicePromptWatcher` (`src/session/choice-prompt-watcher.ts`) marks such a session
`blockedOn: 'choice-prompt'`, which the session list, a huddle's item and chat, and the phone show as waiting. It is
display only: deliveries go by the screen and by `'startup-prompt'`, never by this value. It reads the screen after
output, at most once a second per session, or four times while it is marked (about 0.1 ms each at 120x40, 0.3 ms at
220x90), and not at all while the session is silent. The mark is set when two reads a second apart show the same options, and ends after two reads
250 ms apart without a prompt, so a half-drawn frame changes nothing. A start-up mark wins, and neither watcher clears
the other's. Freezing, restarting or closing the session ends the mark; after a thaw the screen is read again. A CLI
killed at its prompt prints nothing, so its mark stays until the next output.

Known limits: a question without an option list, or with text below its key hints, is not recognised.
A numbered draft in the input box can look like a prompt, which is why every wait has a limit. A screen
that cannot be read counts as no prompt. A key that opens a prompt itself can still be followed by the implied Enter,
when the CLI has not drawn the prompt yet as Helm looks; `{NoSend}` rules that out. A gamepad binding with text types
its text and Enter into an open prompt. A draft whose Enter was held back is in the input box and
still in the pad: sending it again doubles it. A resume that already waits cannot be cancelled from its chip.
A notification shows nothing on the desktop while its session is focused or the screen is locked. An open prompt looks like
silence, so a compact queued in mid-turn can start to wait at it, and is typed right after the answer while the
turn goes on. A killed CLI is not noticed when it dies without a wait before the write, or in the second or two
between the snapshot and the write, nor when the user started it by hand in a plain shell session. When its dead
dialog still reads as an open prompt, nothing is typed, but at the limit the sender hears of an open choice, not
of a CLI that quit.
In the first 60 s of a CLI without a readiness hook, Helm takes a choice screen for a start-up prompt: a
message is then refused at once instead of waiting: as "waiting for a choice" when no start-up rule knows the
screen, else with the start-up wording.

**Hook confirmation.** Timestamps cannot tell a submit from a composer repaint: a message pasted into
Codex ticks the tail twice and still sits unsent. So once a session has reported a `UserPromptSubmit`
hook (recorded by `HookTracker` in `PromptSubmitSignal`), a pass confirms only on a submit hook at or
after the delivery started; otherwise it is `suspected_stuck` and recovery re-sends Enter only. Busy
targets always require a submit hook, even when no hook event has been seen yet, because a queued
message can redraw while the current turn is still running. Fresh Codex spawn context prompts also
require the hook: the configured startup prompt's completion means its Enter was written, not that
Codex finished that turn or is ready for another composer input. These deliveries never use tail
timing to confirm and get one submit-only recovery after the hook wait. For non-busy targets with no
hook history, tail timing remains the fallback. Busy state is checked immediately before each
submit, and the settled Codex fallback covers explicit Enter submissions as well as implied submits.

**Recovery.** A failed pass is remedied, not just logged. Recovery mode is fixed by the first pass so
a stuck CLI is never sent the same message twice. Callers delivering raw terminal control input pass
`retrySubmit: false` to disable it — re-sending arrows or Esc would move a TUI somewhere unintended.

```mermaid
flowchart TD
    D[Write text] --> S[Settle: SUBMIT_SETTLE_DELAY_MS]
    S --> E[Write submit suffix]
    E --> V{Verification pass<br/>submit hook fired? else<br/>tail advanced twice?}
    V -->|yes| C[confirmed]
    V -->|once, then stalled| ST[suspected_stuck<br/>text is on the prompt]
    V -->|never| NS[no_signal<br/>text likely never arrived]
    ST --> R1[Re-send suffix only<br/>max 2 attempts]
    NS --> R2[Re-send text + suffix<br/>max 1 attempt]
    R1 --> V2{Moved?}
    R2 --> V2
    V2 -->|yes| RC[retry_confirmed]
    V2 -->|no| RF[retry_failed]
```

`session_send_text` and `session_send_input` return `deliveryStatus` and `retryCount` alongside
`verified`, so an unattended caller can tell "the CLI is working on it" from "it never got sent".

## Ending a session right after its start

Closing a terminal does not reliably end what runs in it. node-pty queues input and `kill()` until the
terminal's first output, so an early kill used to start the CLI and then close only its shell; a CLI that
is just starting also misses the console's close. On Windows, for a session whose command Helm typed less
than 60 s ago, `PtyManager.kill()` goes through `src/session/pty-tree-end.ts`:

- **No output yet:** the typed command is dropped, so the CLI never starts.
- **Output seen:** a helper process ends everything below the shell, then the terminal is closed. The `exit`
  event comes that much later. The helper is capped at 6 s; if it fails, the terminal is just closed.

A pid is never trusted alone: the shell must match its start time, a child must have a verified parent and
not be older than it, and each process is ended through a handle that keeps its pid from being reused.
A process whose own parent had already exited cannot be linked and is left. What cannot be ended is logged
with its pid. Later closes, plain Shell sessions, app quit and macOS/Linux just close the terminal, so
programs a session started on purpose can outlive it.

node-pty's `kill()` also ends, by bare pid, the processes a helper lists on the console. A normal shell is
gone before the helper looks, and node-pty then killed its old pid 5 s later, whoever had it by then. So
`guardPidKill` (`src/session/pty-safe-kill.ts`) uses the list only while the shell's exit is unreported: node-pty
holds the shell's handle while it runs, so Windows cannot reuse the pid. That cuts the window for a reused pid
from 5 s to a few ms, not to zero: the handle closes just before the exit is reported, and a listed process can
end before the kill. Without a list the closed console ends its processes itself; Windows gives each one that
ignores the close about 5 s.

### When the shell ended first

If only the shell ends (a crash, the task manager), node-pty forgets the console and closing the terminal no longer
reaches the CLI. A quiet terminal then closes by itself after about 1 s; one whose CLI keeps printing stays until the
user closes it. On that close `endOrphansOnClose` (`src/session/pty-orphans.ts`, Windows only) runs a helper that ends
what is left on the console, within a few seconds:

- The console host is found through a process the shell started during its own lifetime. It must be Helm's own child
  and as old as the shell. Without that proof nothing is ended.
- **Limit:** that process must still be running. If a launcher has exited and only the CLI it started is left
  (`cmd /c start "" /b node cli.js`), the CLI lives on. Helm's own launches do not look like that: `claude` and
  `opencode` run directly under the shell, and the npm launchers of `codex` and `copilot` stay until their CLI ends.
- Windows is asked which console host each process has. Only a match is ended, through a handle, never by a bare pid.
- Programs with their own console or none live on. One left in the same console ends with it, as in a normal close;
  that includes one left behind by typing `exit`.
- At app quit the helper does not run: Windows closes the consoles of a process that ends.

## Closing the terminals at quit

node-pty 1.1.0 crashes the process when a terminal exits while Node shuts down, or, without the
[lock that packaging adds](build-and-test.md#the-lock-in-node-pty-windows), when two terminals exit at the same moment. So `PtyManager.killAll()` closes them in turn and the cleanup waits for their exits
before Helm quits:

- Each terminal gets up to 250 ms before the next one closes. After 2 s the rest close together.
- The whole wait is capped at 3 s, whatever the number of sessions. What has not exited by then is logged.
- Terminals of sessions closed just before the quit are waited for too.
- node-pty's exit event alone is not enough: when a CLI ignores the close it comes after about 1 s without an
  exit code, while the shell lives up to 5 s. The wait goes on until the exit code is known.
- The wait comes after all saving. `beginShutdown()` keeps these exits from closing any session.

A restart and an update quit through the same cleanup.

### Known crash at quit: Electron 41, not Helm

How to recognise it: a dump with exception `0x80000003` and the text `PostQueuedCompletionStatus: (6)`, and no
`conpty.node` on the crashing thread. It comes after all saving.

**What Electron says** ([electron#52956](https://github.com/electron/electron/pull/52956), a backport of
[node#61999](https://github.com/nodejs/node/pull/61999)): at shutdown Node closes the loop for delayed worker tasks,
a V8 worker thread can still post one, and on Windows libuv then ends the process. Fixed first in Electron
**42.10.0**, **43.5.0** and **44.1.0**. No 41.x release has the fix.

**What we measured** (2026-12-25, Electron 41.10.4, sandbox with 1 to 7 mock CLIs, same script for both builds):

| Build | Quits | This crash | Crash in `conpty.node` |
|---|---|---|---|
| Waits for the terminals at quit | 32 | 0 | 0 |
| Same code without that wait | 22 | 1 | 2 |

So the wait is not needed for this crash. Whether it makes the crash more or less likely is not known: too few
cases, and it was seen once in earlier runs with the wait too. Not tested: a fixed Electron version. Remove this
note after the upgrade.

## Key Modules

| Module | File | Role |
|--------|------|------|
| PtyManager | `src/session/pty-manager.ts` | Spawns node-pty processes (cmd.exe), routes stdin/stdout, handles resize/kill. `deliverText()` is the single programmatic delivery path — framing via `BracketedPasteTracker`, suffix as a separate write after the settle delay, no IPC involved. `write()` marks session activity for every caller. `beginShutdown()` latches app quit: PTY exits after it still free local bookkeeping but no longer emit `exit`, so a quitting app never looks like a wave of closed sessions |
| BracketedPasteTracker | `src/session/bracketed-paste-tracker.ts` | Per-session DEC 2004 state scanned incrementally from PTY output — the main process's source of truth for framing. `waitUntilEnabled()` spends the readiness budget for a just-spawned CLI and bails out if the PTY dies. Cleared on exit/kill/killAll so a reused session id starts disabled |
| PTY orphans | `src/session/pty-orphans.ts` | Ends what is left on a terminal's console when its shell ended before the terminal was closed. See [When the shell ended first](#when-the-shell-ended-first) |
| StateDetector | `src/session/state-detector.ts` | Tracks PTY I/O activity (active/inactive/idle levels via `activity-change` events). `processOutput()` handles PTY stdout (activity only). `markActive()` handles PTY stdin (activity only, no keyword scan). `markResizing(sessionId)` handles resize — sets per-session flag that makes `processOutput()` skip activity promotion for 1s; prevents false green dots from tab-switch redraws. `markRestored(sessionId)` handles session restore — suppresses activity promotion for 3s grace period; prevents shell startup output from promoting restored sessions to green |
| TerminalOutputBuffer | `src/session/terminal-output-buffer.ts` | Per-session raw and ANSI-stripped line tails (500 lines) behind `session_read_terminal` and remote snapshots. A cursor-addressed TUI (Codex/Ratatui) repaints without newlines, so its "partial line" would grow for the whole turn and be re-split on every chunk; the partial is capped at `PARTIAL_LINE_MAX_CHARS` (`src/utils/partial-line.ts`, 64K chars), keeping its end. A cut inside an escape sequence (a CSI, or an OSC/DCS string such as a long hyperlink or OSC 52 clipboard payload) drops the rest of that sequence, so a replay never prints a stub; a cut in plain text keeps everything. Modes set in the dropped head (`?1049`/`?47`/`?1047` alternate screen, `?25` cursor hidden, `?2004` bracketed paste; `src/utils/terminal-modes.ts`) are re-emitted at the start of the raw partial, so an attach replay of a never-newline TUI still enters the alternate screen. The renderer's `PtyOutputBuffer` applies the same cap. Keyword detection is unaffected: state, pattern and startup-prompt matching run on each chunk, not on these buffers. |
| TerminalReplayBuffer | `src/session/terminal-replay-buffer.ts` | The raw PTY stream per session, replayed by `terminal:attach` when a terminal is rebuilt in another window (a session moving to or from a [grid window](grid-window.md)). Bounded at 2M characters per session (the figure the renderer's hidden-output queue uses; roughly 15-25k lines, more than the 10k-line xterm scrollback it feeds): the oldest chunks go first, the head is trimmed to a whole line, and the private modes the dropped text set (alternate screen, hidden cursor, bracketed paste) are carried forward. The replay is written through `TerminalView.writeReplay`, which drops xterm's answers to any queries inside it (`renderer/terminal/replay-gate.ts`). |
| PipelineQueue | `src/session/pipeline-queue.ts` | Auto-handoff: routes queued tasks to waiting sessions. Handoff triggers on completed or idle state transitions |
| InitialPrompt | `src/session/initial-prompt.ts` | Converts sequence parser syntax to PTY escape codes, sends after configurable delay. `onComplete` callback signals when all items are done |
| SequenceParser | `src/input/sequence-parser.ts` | Parses `{Enter}`, `{Ctrl+C}`, `{Wait 500}` etc. into typed actions |
| TerminalView | `renderer/terminal/terminal-view.ts` | xterm.js wrapper with fit/search addons, OSC title change callback. Optional `onScrollInput` callback for gamepad scroll-specific PTY writes. `scroll(direction, lines)` method: normal buffer → `scrollLines()` viewport scroll; alternate buffer → PageUp/PageDown escape sequences to PTY via `onScrollInput` (falls back to `onData`). Mouse wheel handled natively by xterm.js v6 SmoothScrollableElement — no custom interception. PageUp/PageDown key handler: normal buffer → `scrollLines()` viewport scroll; alternate buffer → xterm.js sends to CLI natively |
| TerminalManager | `renderer/terminal/terminal-manager.ts` | Multi-terminal switching, lifecycle. `deselect()` pauses keyboard relay without destroying terminal. Accepts `contextText` forwarded to main process via `ptySpawn()`. `adoptTerminal()` creates a TerminalView for externally-spawned PTY sessions without calling `pty:spawn`. Capture-phase `mousedown` listener on terminal elements blocks right-click (button 2) from reaching xterm.js paste handling. `switchTo()` calls `pty:markSwitching` before fit() to suppress false activity promotion during terminal switching. Owns `PtyOutputBuffer` for preview data. `setOnTitleChange()` routes terminal title events to renderer state. `writeToTerminal()` writes PTY output directly to xterm.js (no filtering). `setVisibleOrderProvider()` supplies the sidebar's visible session order used for hand-over when the active terminal is destroyed or detached |
| SuccessorPick | `renderer/terminal/successor-pick.ts` | `resolveSuccessorSessionId(orderedVisibleIds, liveTerminalIds, closedId)` — which terminal takes the active slot after a close. Walks forward from the closed session's slot in visible order, wraps once, returns `null` when no visible session survives |
| MouseTrackingGuard | `renderer/terminal/mouse-tracking-guard.ts` | Why: CLIs like Copilot CLI enable xterm mouse tracking, so plain click-drag goes to the app and copying needs Shift+drag. Unless the CLI type sets `mouseTracking: true`, TerminalView registers DECSET/DECRST (`CSI ? … h/l`) parser handlers that swallow mouse modes 1000/1001/1002/1003/1005/1006/1015/1016; non-mouse modes in a mixed sequence are re-written so they still apply. Handled in the xterm parser, so sequences split across PTY chunks are still caught |
| PtyOutputBuffer | `renderer/terminal/pty-output-buffer.ts` | Ring buffer for PTY output per session (ANSI-stripped plain text). Used by Session List preview tails |
| Bindings | `renderer/bindings.ts` | PTY-aware input routing: voice OS-default (robotjs) with PTY opt-in via `target: 'terminal'` + `keyToPtyEscape()` (F1-F12 VT220 sequences) |
| PasteHandler | `renderer/paste-handler.ts` | Document-level Ctrl+V interceptor: reads clipboard, writes to active PTY via `ptyWrite()` regardless of DOM focus. Skipped when any modal overlay is visible (selection-mode modals own all keyboard input) |
