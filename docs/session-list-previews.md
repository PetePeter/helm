# Session List previews and message flights

Each Session List row shows a live tail of its session's terminal (when the list
is wide enough, see [session-list-rows.md](session-list-rows.md)), and the list
animates messages sent from one session to another. The preview tail is passive:
it does not change the active terminal or receive input.

Sessions marked hidden stay alive and keep their state across restarts, but are
left out of the Session List and its navigation. The active session remains in
the list while selected. Use the **Show hidden (N)** link under the list to reveal
other hidden sessions; it appears only when there are rows to reveal.
Each row's actions menu can hide or restore that session.

```mermaid
graph LR
  MP[Main: HelmSessionDeliveryService<br/>holds the PTY write] -->|onSessionMessageFlight| SL[SessionList.vue<br/>useMessageFlights]
  SL -->|row / collapsed group header / none| ANIM[Envelope animation]
  ANIM -->|animationend, or no target| ACK[ackSessionMessageFlight]
  ACK --> MP
  OB[PtyOutputBuffer.getLastLines] --> PV[useSessionPreviews] --> SC[SessionCard preview]
```

## PTY preview

- **Source:** the renderer's existing `PtyOutputBuffer`, which is already
  ANSI-stripped. The preview never copies PTY data into a store, takes focus,
  or writes a terminal. Clicking the row selects the session as before.
- **Lines:** the last N *non-blank* lines, N from the setting below. TUIs pad
  their output with empty rows, so the raw last N lines are often blank. N is
  asked per read (`linesFor(sessionId, n)`) rather than fixed when the composable
  is created, because the user changes it while rows are mounted.
- **Throttle:** buffer updates bump one version counter at most every 250 ms, so
  a burst of `pty:data` re-renders once rather than per chunk.
- **Late manager:** dock panes mount before `useAppBootstrap` builds the
  `TerminalManager`, so the composable subscribes to `onTerminalManagerChanged`
  instead of reading the buffer once at setup.
- **Setting:** Settings → Sessions → Session list → *Preview lines*: Off, 1, 2, 3 (default),
  5 or 8. Persisted as `sessionPreviewLines` with the session-group prefs. Off
  keeps rows compact at every width. Every row previews, not only the selected
  one: the old "selected only" mode existed to save height, and a column beside
  the row costs none.
- **Migration:** settings files written before the line count carry
  `sessionPreviewMode`. `off` becomes Off; `on` and `selected-only` become 3
  (`resolveSessionPreviewLines`). A stored line count always wins, and the old
  key is not written back, so the first save completes the migration.

## Scheduled-task indicator

Local session rows show a clock when a pending direct-mode task targets that session.
If several tasks target one session, the tooltip shows the one with the nearest next
run. Spawn-mode tasks, disabled tasks, and tasks with `scheduleKind: none` are hidden.

`SessionList` loads task data through the scheduler preload API and refreshes from
the existing `onScheduledTaskChanged` event, which covers creation, edits, runs,
cancellation, completion, and deletion. Peer session lists do not load local tasks.

## Unread Chat count

Local session rows show an outlined `N new` chip after the session name when
that session has unread Chat messages (one of the row's two chips; see
[session-list-rows.md](session-list-rows.md)). It counts incoming journal messages;
user-originated turns and typed system records are excluded. The count comes
from `useChatStore` and clears when that session's thread is visible in the
active Chat pane. Peer rows do not show the local Chat count.

## Message flights

The delivery service broadcasts a flight **before** it pastes an inter-session
message, and holds the paste until the renderer acks it. Landing the envelope
is what releases the message.

| Case | Behaviour |
|------|-----------|
| Recipient row rendered | Envelope flies there; ack on `animationend`; the row flashes accent for 0.6 s |
| Recipient inside a collapsed group | Lands on that group's header |
| Recipient not rendered (closed, filtered) | Acked at once, with no animation |
| Sender has no row (phone proxy, peer) | Flies in from the list's top-right corner |
| Session List unmounted mid-flight | Every pending flight is acked on unmount |
| No Session List mounted at all | Main-process timeout (`HELM_MESSAGE_FLIGHT_TIMEOUT_MS`, default 1.6 s) releases it |

A paste is never held hostage to a missing target. Anchors are matched by
comparing `dataset` values, not by building an attribute selector, because
session ids and paths contain characters that would need CSS escaping.
Envelope colours come from `MESSAGE_FLIGHT_COLORS` in `renderer/state-colors.ts`:
blue for a first send, amber for a reply within the reply window.

## Context fill graph

On desktop a row shows context only as its status ring; hovering the ring (tapping it on Android) opens one usage chart, identical on both: context, 5h and Week overlaid as **% used** over the last 5 h (`usage-chart.ts`, mirrored in Android `UsageChart.kt`), with a Context / 5h / Week bar row under it. Context % is measured against the ring's circle, so the dashed amber/red guides sit where the ring turns (red at 90) and an overflowing session reads above 100 — the chart's top edge then rises and a dim dash marks 100. Why one chart: the three numbers answer one question (how close am I to a wall), and a shared scale lets them be compared at a glance. The row stays uncluttered: no inline graph or `ctx`/% text. Android rows carry a small graph over the last 2 hours (`ROW_SPAN_MS`), the same span on every row so rows are comparable.

```mermaid
graph LR
  SL[statusline / transcript / API] --> T[SessionContextUsageTracker]
  T -->|contextUsage + contextHistory| SI[SessionInfo]
  SI -->|serializeSession| Y[sessions.yaml]
  SI -->|session:updated| R[SessionCard → ContextRing]
```

- **Why the tracker owns the history:** every snapshot already passes through `SessionContextUsageTracker.storeUsage`, so each reading lands in `contextHistory` without a second producer. The history is capped at `CONTEXT_HISTORY_LIMIT` (120) points, and a reading equal to the last one is skipped, so idle refreshes do not flatten the trend.
- **Why it is persisted:** a restored session keeps its trend, including any `/compact` drops, which appear as ordinary points.
- **Subscription quota (5h / weekly):** `SessionQuotaUsageTracker` holds one runtime-only snapshot per account scope (`quotaScope`: profile + provider + `CLAUDE_CONFIG_DIR` / `CODEX_HOME`) and shows it on the ring's hover card. Claude reports it on the statusline; Codex has no statusline, so `readCodexTranscriptQuota` reads `rate_limits` from the latest `token_count` in its rollout JSONL on each transcript refresh. Windows are matched by length (300 / 10080 min), not slot, and stamped with the log line's time, so an idle Codex drops its bars after 15 min like Claude.
- **Burn rate:** the tracker also keeps a coarse in-memory history on the snapshot (one point per 10 min, last 5 h; `quota-burn.ts`, mirrored in Android `QuotaBurn.kt`). The card shows the slope over the last hour (`N%/h · out in 3h 20m`, red when it runs out before the reset, else `lasts to reset`) and its line on the usage chart: 5h in pink (`--quota-5h`), Week in blue (`--quota-week`) — bars, labels and lines alike, never the context accent — hue rather than dashes, because dashes mean limits on the context graph. Why coarse: the history rides on every session row, including over BLE to the phone. Readings before a reset (a drop in used %) are ignored; under 10 min of readings shows no rate. The history (percentages and timestamps only, keyed by the opaque scope hash) is saved to `quota-history.json` in the profile config dir, so a restart does not wipe the graph. The graph stays hidden until it covers 30 min (`QUOTA_GRAPH_MIN_SPAN_MS`); with less it would be a dot at the right edge of an empty box.

```mermaid
graph LR
  CS[Claude statusline] --> Q[SessionQuotaUsageTracker]
  CT[Codex rollout token_count] --> Q
  Q -->|quotaUsage, same scope| SI[SessionInfo]
```

- **Colour:** the graph is `--accent`, turning `--status-blocked` (amber) above the amber limit and `--danger` above the red limit. With no known window it scales to the peak; with no limits it stays green.

### Warning limits — per CLI type

One rule, `src/session/context-limits.ts`, serves the desktop row, `session_get` and the phone:

```mermaid
graph LR
  Y[cli-types.yaml<br/>contextLimits?] --> R{manual limits set<br/>and red &gt; amber?}
  W[context window<br/>CLI-reported or contextWindow] --> R
  R -->|yes| M[amber / red tokens as set]
  R -->|no, window known| A[75% / 90% of window]
  R -->|no window| N[no limits: stays green]
  M & A --> D[SessionCard ring]
  M & A --> G[session_get: limits + level]
  M & A --> P[chat reply: contextAmber / contextRed]
```

- **Auto by default:** amber above 75%, red above 90% of the window.
- **Manual:** Settings → CLI tools → *Manual context warnings* stores `contextLimits: { amber, red }` in tokens. Absolute counts suit long-window models where 75% is far past where quality drops. The same screen edits `contextWindow`, the fallback window for CLIs that report none.
- **Why the row resolves limits itself:** `SessionCard` already looks up its CLI type for the cache fade, so a settings change recolours rows at once, with no new field on the persisted snapshot.
- **Hover card:** it is fixed-position and teleported to `body`, so the sidebar's scroll container cannot clip it.

## User notes (📝)

The 📝 button beside 🔗 (shown on hover) on a desktop row asks for a short note. On OK the note joins that row's notification carousel as its newest entry, so a note and any `notify_user` messages share one stack. The stack is the row's 🔔N chip; the carousel opens on click. It is stored with them (`llmNotifications` in localStorage) and survives a restart. Desktop only.

While the stack holds a note, the carousel and the row are a solid, steady `--info` blue. They do not pulse: a note is a reminder you left yourself, not a request for attention like [flash_attention](flash-attention.md). Dismissing the note deletes it, and the blue clears once no notes remain.

```mermaid
graph LR
  B[📝 → form modal] -->|OK| S[llmNotifications store<br/>kind: note, prepended]
  S --> C[NotificationCarousel<br/>jumps to the note, blue]
  S --> R[SessionCard .user-noted]
  C -->|Dismiss| X[note deleted]
```

The session ETA takes the row's time slot on line 1 (see [session-eta.md](session-eta.md)).
