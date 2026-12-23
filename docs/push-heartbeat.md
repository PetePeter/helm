# Push heartbeat

Main tells the main window about changes with pushes (`webContents.send`). When a push is
late or lost, neither side notices: main believes it was sent, the window shows an old
state. The heartbeat makes that visible in the log and lets the window catch up.

> **The cause is not found.** On 23 December 2026 the main window handled pushes later and
> later, up to 80 minutes, and after that seemed to receive none at all, while typing and
> calls still worked. An overloaded window is the best explanation for the growing delay,
> but that is not proven for Helm. Why pushes then stopped is unknown and was not
> reproduced. The heartbeat is a safety net: it detects the fault and limits the damage.
> It does not prevent it.

## How it works

```mermaid
sequenceDiagram
    participant M as Main (PushHeartbeat)
    participant W as Main window (usePushWatch)
    loop every 15 s
        M->>W: push push-heartbeat:beat (time sent)
        W->>M: call push-heartbeat:confirm (same time)
    end
    Note over M: newest confirmed beat older than 60 s:<br/>one warning in the log
    loop every 30 s
        W->>M: call push-heartbeat:status
        M-->>W: late, number of late periods
        W->>M: calls: sessions, grids, factories, plans on screen
    end
```

Main is the only judge. The window asks by call, because a call still gets an answer when
pushes do not arrive.

- **One warning per late period**, `[PushHeartbeat] Pushes to the main window are late or
  lost`, with the time of the last confirmed beat. The period ends when a beat is confirmed
  within 30 s; old beats that trickle in do not end it. The end is logged too.
- **No false warnings.** Silence does not count while the window is hidden, minimised,
  loading or crashed, before a new page listens (start, reload), or when main's own timer was held up (the
  PC slept). After any of these the full 60 s start again. The price: a fault that starts
  in a hidden window is reported only after the window is shown.
- **The fetch must not add to an overload.** Rounds never overlap. The next fetch waits at
  least a minute, and 20 times as long as the last round took (at most 30 minutes), so a
  slow window spends about 5% of its time on it.
- **One more fetch after recovery**, because pushes from the late period may be lost. The
  number of late periods shows one that began and ended between two questions.
- **An old push never undoes what was fetched.** From the first fetch in a late period until
  pushes are in time again, a push may be older than the fetched state. A grid push then only
  makes the window read the grids again; a session or activity push is ignored, and the next
  fetch brings the current row. A push up to 30 s old can still show an older state for a
  moment just after recovery; the newer pushes behind it correct that.
- **Each source on its own.** One that fails or gives no answer within 60 s does not hold up
  the others, and is not started again on top of a run that still hangs (for 30 minutes).
- **The sidebar focus stays put.** This refresh runs without the user asking for it.

## What it does not recover

Terminal output (`pty:data`) is only pushed, so an open terminal stays behind. Chat,
handover notices, drafts and to-dos are not fetched again either. Grid windows and planner
pop-outs have no heartbeat.

## Files

| File | Role |
|------|------|
| `src/electron/push-heartbeat.ts` | The judge: beats, confirmations, late or not |
| `src/electron/ipc/push-heartbeat-handlers.ts` | Connects it to the main window and IPC |
| `renderer/composables/usePushWatch.ts` | Confirms beats, asks, throttles the fetch, says when pushes cannot be trusted |
| `renderer/composables/useAppBootstrap.ts` | `PUSHED_STATE_SOURCES`: what is fetched |
