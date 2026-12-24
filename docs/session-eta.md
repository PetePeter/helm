# Session ETA

The session's LLM can set an expected finish time for its current multi-step
request. Helm does not change the ETA it sets, but it scores every estimate
against when the work actually finished and learns a confidence range from that
history.

## MCP tools

`session_eta_set` acts only on the authenticated caller's own session. Supply
exactly one of:

```text
session_eta_set(minutes=25, note="review tests")
session_eta_set(at=1792288800000, note="finish handoff")
```

`minutes` is a positive number from now. `at` is an absolute epoch-millisecond
timestamp in the machine's clock; a past time is accepted and appears overdue.
The optional note is trimmed. Setting a new ETA replaces the previous one.

`session_eta_clear()` removes the estimate. Both changes persist with the
session and are returned as `your_eta` by `session_info` and as `eta` by
`session_get`, `session_list`, and session-list deltas. The record contains
`at`, `setAt`, and an optional `note`.

## Desktop row

The desktop session row shows `🏁 HH:MM` in local time in the row's one time slot
(it replaces the time since the last prompt while an ETA is set; that time moves to
the row tooltip), followed by `(~N)` once
the estimate carries a learned range (N = half the range, in minutes). Its tooltip includes the
ETA, time remaining, the 80% range (or "no range yet"), set time, and optional
note. After the ETA passes, the row
shows `🏁 late Nm` in warning amber. It uses the existing elapsed-timer tick.

The hook places one `[HELM_ETA]` reminder (its own `etaPrompt` injection) beside
`[HELM_TODOS]`, asking the LLM to set and update its estimate when it takes on
multi-step work, to re-set with `rescope` when the scope changes, and to call
`session_eta_clear` the moment the work is done. The Stop reminder fires once
per estimate's `setAt`; resetting the ETA re-arms it. Open ETA and todo reminders
share one Stop block per user message, even when both apply. An unchanged ETA
does not nag again on replies from another session. Both stand down while a
self-requested compact is pending — see [todos.md](todos.md).
The phone has no ETA display.

## Accuracy and confidence range

Each estimate is scored when it closes (`src/session/eta-tracker.ts`) and
appended to `estimates.jsonl` in the time-tracking dir.

```mermaid
stateDiagram-v2
    [*] --> Open: session_eta_set
    Open --> Open: session_eta_set (revise)
    Open --> Cleared: session_eta_clear (any time before the cap)
    Open --> Rescoped: session_eta_set with rescope
    Rescoped --> Open: fresh clock + first guess
    Open --> Unmarked: cap passes (3× first guess, min 1h)
    Open --> Unmarked: session closed
    Cleared --> [*]
    Unmarked --> [*]
```

- **Re-setting never restarts the clock.** The actual time runs from the first
  set to the clear and is scored against the *first* guess, so re-setting a
  tiny ETA over and over only shows as late. A re-set moves the shown time.
- **Rescope** is the honest exit when the work itself changes: `session_eta_set`
  with `rescope: "<reason>"` closes the open estimate as *rescoped* — left out of
  on-time, slip and learning, but counted on its own tile and listed with its
  reason — and starts a fresh clock and first guess.
- **A late clear still counts**, at its real end, so long overruns teach the
  learned range instead of vanishing from it.
- **Unmarked**: never cleared within the cap — 3× the first guess, at least 1h,
  checked by a 1-minute sweep; a re-set never moves it, only a rescope does — or the session was
  closed with an estimate open. Its end is capped there.
- **Learning** uses only cleared estimates whose first guess was 5m or more,
  for the same CLI type **and** folder, newest 50. With 5+ samples, the P10–P90
  of actual ÷ predicted is scaled onto each new estimate and stored on it as
  `range {lo, hi, samples}` — so it persists, reaches `session_info`, and needs
  no renderer arithmetic.

## Overrun watchdog

Opt-in per CLI type (Settings → Tools → *type* → Behaviour → **Stop on ETA overrun**, stored as `overrunStopPercent`; absent/0 = off). Its job is to break death spirals: a session grinding far past its own estimate is usually stuck, not nearly done.

```mermaid
flowchart LR
  T[60 s ETA sweep] --> C{elapsed &gt; estimate × 1 + threshold%<br/>and not yet fired?}
  C -- no --> T
  C -- yes --> M[mark eta.overrunAt] --> S[CLI stop action<br/>Helm actions → stop, else Esc burst]
  S --> W[wait 3s] --> I{idle?}
  I -- "no, < 5 stops" --> S
  I -- "no, 5 stops" --> G[give up, log]
  I -- yes --> N["[HELM_OVERRUN] reminder:<br/>stuck? ask helper. else rescope"]
```

- **Stop until idle, then nudge.** A reminder typed into a CLI still cancelling its turn sits unsent (Codex swallows the Enter), so Helm repeats stop + 3 s wait up to 5 times until the session reads idle, then delivers the reminder with submit verification and retry. Still busy after 5 → no reminder, logged. At an open permission or choice prompt no key is sent and the estimate is not marked, so the next sweep tries again; once a stop has gone through it is never repeated.
- **Once per estimate.** `eta.overrunAt` is set before the stop, so a failed stop never retries every minute. Any `session_eta_set` builds a fresh estimate without the marker, which rearms it against the new time.
- **Who to ask**, first that still exists: `reportsTo` (the orchestrator) → `createdBySessionId` (the local session that called `session_create`, any role; persisted) → the user.
- The stop is the same `stopSession` path Quick Compact uses, so a CLI type's configured stop sequence applies.

## Statistics → Estimates

The Statistics pane's third tab (`EstimatesView.vue`) shares the period and
anchor with Timesheet/Tokens and adds a folder filter: tiles (on-time % against
the first guess, median slip, count, unmarked), a predicted-vs-actual scatter
coloured by CLI with unmarked as amber rings, an actual ÷ predicted histogram,
and an on-time % trend per period column. The charts stack full width;
each zooms on wheel/pinch, pans on drag, resets on double-click, and a
refresh with unchanged data leaves the zoom alone. The
data comes from `time:estimates` (also `view: 'estimates'` on the phone's
statistics route); see `src/session/eta-stats.ts`.
