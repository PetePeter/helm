# Pattern Matcher

User-defined regex rules that watch a session's terminal output and react — either
by sending text back immediately, or by scheduling a resume for later.

## Why this exists

CLIs stall in predictable, textual ways. A rate-limited agent prints
*"resets at 3:00 PM"*; a tool prints a prompt that always wants the same answer; a
long-running job prints a banner right before it needs a nudge. Each of these is a
string the user could react to manually — if they were watching.

The pattern matcher turns "I always do X when I see Y" into configuration. Two
action types cover essentially all of it:

- **`send-text`** — the answer is immediate and constant.
- **`wait-until`** — the output tells you *when* to come back, and the delay is far
  longer than a human wants to babysit. This is the rate-limit case: parse the time
  out of the message and let the app resume the session unattended.

A third action, **`restart`**, covers a CLI that is alive but wedged: it kills the
PTY and, once the exit has landed (a late exit would remove the new session), restores
it from the recycle bin — the same resume-by-`cliThreadId` path as a bin restore,
under the same session id. Helm ships one built-in rule per CLI family, kept out of
the user's editable list and appended after it so user rule indices stay stable:
Copilot CLI's bundled xterm-headless can throw `Cannot set properties of undefined
(setting 'isWrapped')` mid-input, leaving the input region dead until a restart.
A factory member is never restarted: the bin does not restore one, so the kill would lose it. Helm refuses
before the kill, logs it and tells the member's manager once.

Rules are **per CLI type**, because the strings being matched are a property of the
tool, not of a particular session or directory.

## Architecture

```mermaid
graph LR
    PTY[(PTY stdout chunk)] --> SD["StateDetector.processOutput"]
    SD --> PM["PatternMatcher.processOutput<br/>(sessionId, cliType, raw)"]
    PM --> STRIP["stripAnsi"]
    STRIP --> RULES["profile YAML<br/>patterns[] for cliType"]
    RULES --> CD{"cooldown ready?<br/>per session · per rule"}
    CD -->|no| SKIP["skip"]
    CD -->|yes| RX["cached RegExp (case-insensitive)"]
    RX -->|match| A1["action: send-text<br/>parseSequence → actionToPtyData"]
    RX -->|match| A2["action: wait-until<br/>TimeParser(capture) ?? waitMs"]
    A1 --> W["ptyWriteFn(sessionId, data)"]
    A2 --> TIMER["setTimeout → onResume"] --> W
    A2 -.->|"schedule-created"| UI["SessionCard ⏰ HH:mm [×] chip"]
    UI -->|"pattern:cancelSchedule"| PM
```

## Key modules

| File | Role |
|------|------|
| `src/session/pattern-matcher.ts` | `PatternMatcher` — matching, cooldown, schedules, events |
| `src/config/loader.ts` | `PatternRule` interface + the profile YAML `patterns` array |
| `src/utils/time-parser.ts` | `parseScheduledTime()` — turns a captured time string into a `Date` |
| `src/input/sequence-parser.ts` | `parseSequence()` — sequence syntax → actions |
| `src/input/sequence-executor.ts` | `actionToPtyData()` — action → PTY escape bytes |
| `src/electron/ipc/pty-handlers.ts` | `pattern:cancelSchedule` |
| `src/electron/ipc/tools-handlers.ts` | `tools:getPatterns` / `addPattern` / `updatePattern` / `removePattern` |
| `src/electron/preload/domain-api.ts` | `patternCancelSchedule`, `toolsGetPatterns`, `toolsAddPattern`, `toolsUpdatePattern`, `toolsRemovePattern` |

`PatternMatcher` is constructed with two injected functions — `ptyWriteFn` and
`getPatternsFn(cliType)` — so it has no direct dependency on `PtyManager` or
`ConfigLoader` and can be driven entirely from a test.

## Rule shape (`PatternRule`)

| Field | Applies to | Meaning |
|---|---|---|
| `regex` | both | JavaScript regex source, no delimiters. Compiled with the `i` flag — matching is always case-insensitive. |
| `action` | both | `'send-text'` or `'wait-until'` |
| `sequence` | `send-text` | Sequence text sent to the PTY the moment the rule fires |
| `timeGroup` | `wait-until` | **1-based** capture-group index holding the scheduled time string |
| `waitMs` | `wait-until` | Fixed fallback delay, used when `timeGroup` is absent or its capture fails to parse |
| `onResume` | `wait-until` | Sequence sent when the timer fires |
| `cooldownMs` | both | Suppression window after firing. Default **300 000 ms (5 min)** (`DEFAULT_COOLDOWN_MS`). |

Rules live in the profile YAML under each CLI's `patterns` array, so switching
profiles switches the whole rule set along with everything else.

Startup trust prompts use a separate regex-only `startupPrompts` array. These
rules are case-insensitive and are matched against what the terminal **shows now** (the
visible rows of PtyManager's headless-xterm screen, the model behind `session_read_terminal`
mode `screen`), from spawn until the CLI is ready (60 seconds, extended while a prompt is still
showing). Not the output stream: TUIs repaint their dialogs in place (cursor home, erase-line,
words spaced by cursor-forward), and a prompt already answered is gone from the screen though its
bytes remain in history. A match only counts while it is the live bottom of the screen: at most
four non-blank lines (its other options and footer) below it. An inline TUI leaves a dead dialog
above whatever came next (exit text, a relaunched CLI), and that must not block the session
forever (UAT U14d). When several rules match, the lowest on screen names the prompt, so
the current rules anchor on an option label. A match marks the session `blockedOn:
'startup-prompt'`, which holds every text delivery and refuses `session_send_text`
until the prompt is gone (see
[software-factory.md](software-factory.md#folder-trust-for-new-worktrees)). The rules
themselves never write; Helm tells the creator session, or raises an alert, unless the prompt is
a folder-trust dialog for the session's own folder, which Helm answers. The shipped rules live in
`src/config/startup-prompt-rules.ts`; each folder-trust definition also names its first row (`title`), whether it shows the folder (`namesFolder`), its accept
option's label (`acceptOption`), the cursor glyph of the selected row (`selectedMarker`) and
the key that steps toward it (`moveKey`), so the answer is verified on the rendered screen
before any Enter. A CLI type with no `startupPrompts` value
inherits its stored `provider`'s defaults, or without a provider the dialogs that show their folder
(Claude, Copilot); `startupPrompts: []` turns start-up prompt detection
off, the shape check below included.

**Prompts no rule knows.** CLIs reword their prompts (Codex 0.178 did), so the watcher also looks at
the screen's shape, for every CLI type: `findOpenPrompt` (`src/session/open-prompt.ts`) takes the last
row marked `❯`, `›` or `>` and calls it an open prompt when it is one of several options at the live
bottom of the screen, numbered or above a menu footer (*enter to select*, *esc to cancel*). A composer
or status line below means none is open. Such a prompt blocks and alerts like a known one, but Helm
never answers it.

Known gaps: a start-up screen without that shape (free text, "press any key") is not noticed, and text
is released into it once the CLI reports ready, its screen has settled or the 60 seconds are over; so is a prompt that first
paints after that. A numbered draft in a composer with nothing at all below it reads as a prompt until
it is sent.

On Windows the PTY is an interactive cmd.exe, so it outlives a CLI that quits during startup
(*No, exit* on its trust dialog). A delivery that was held is therefore checked when it is
released: if the CLI had turned bracketed paste (DEC 2004) on and it is still off after a 1.5 s
settle, the CLI is gone and cmd.exe owns the PTY. The text is dropped (`CliExitedError`), and
the creator session is told once, or an alert is raised (UAT U14c). The settle exists because
Claude Code turns the mode off for a moment while its trust dialog is answered. Known gap: a CLI
that quits before it ever turns the mode on is not detected this way. The start-up rename is left out
then ([config-system.md](config-system.md)); any other start-up text is still typed into the shell.

## Matching pipeline

1. **ANSI strip.** The shared `stripAnsiSequences()` helper removes CSI and OSC sequences
   (including partial OSC) so a rule author writes patterns against the text they
   can *read*, not against colour codes interleaved with it.
2. **Early exit.** No rules for this CLI type → return immediately. This runs on
   every stdout chunk, so the empty case must be free.
3. **Cooldown gate first, regex second.** `isReady()` is checked *before* the regex
   runs — a suppressed rule costs nothing.
4. **Compiled-regex cache** keyed by `cliType:index:pattern`. An invalid regex is
   cached as `null` and logged once rather than throwing per chunk.
5. On a match: record the fire time, emit `pattern-matched`, dispatch the action.

## Cooldown semantics

Cooldown is tracked **per session, per rule** (`Map<sessionId, Map<ruleIndex, ts>>`).

This granularity matters. A rule that matches a common phrase would otherwise
re-fire on every redraw of the same screen — TUI CLIs repaint constantly, so the
same line appears in dozens of consecutive chunks. Per-session scoping means one
noisy session cannot silence a rule for the others.

## Scheduling (`wait-until`)

- Time resolution order: **capture group** (`timeGroup` → `parseScheduledTime`) →
  **fixed `waitMs`**. If neither yields a time, nothing is scheduled.
- **One pending schedule per session.** A new schedule replaces any previous one for
  that session — the most recent instruction from the CLI wins.
- On fire: `onResume` goes out as a sequence through the normal delivery, and
  `schedule-fired` is emitted. `{Enter}` is a real key press after the text, not part of
  the paste, and `{Wait N}` pauses. No Enter is added that the rule does not name.
- A resume waits up to 10 min while a permission or choice prompt is open, then it is given
  up and the user is notified ([Open choice prompts](terminal-architecture.md)). A
  `send-text` rule does not wait: it is often written to answer a prompt. Once a resume
  waits, its chip is gone and it cannot be cancelled.
- `cancelSchedule(sessionId)` clears the timer and emits `schedule-cancelled`.
- `removeSession(sessionId)` (session closed) cancels the schedule *and* drops the
  cooldown state.
- `dispose()` cancels every timer on shutdown — a stray `setTimeout` would keep the
  process alive.

### Sequence conversion

For `send-text`, `sequenceToString()` flattens parsed actions into a single PTY string: `text` is
appended verbatim, `key` and `combo` go through `actionToPtyData()`. `wait` and
modifier actions are **ignored** here — this is a fire-and-forget suffix write, not
a timed playback, so there is nothing to pause between.

## Events

| Event | Payload | Emitted when |
|---|---|---|
| `pattern-matched` | `{ sessionId, cliType, ruleIndex, matchedText }` | Any rule matches |
| `schedule-created` | `{ sessionId, scheduledAt, ruleIndex }` | A `wait-until` rule scheduled a resume |
| `schedule-fired` | `{ sessionId }` | The timer fired; `onResume` is sent, or waits at an open prompt |
| `schedule-cancelled` | `{ sessionId }` | Cancelled by the user, session close, or replacement |
| `resume-undelivered` | `{ sessionId, reason }` | The resume was given up at an open prompt |

## IPC channels

| Channel | Purpose |
|---|---|
| `tools:getPatterns(cliType)` | Read the rule list for a CLI type |
| `tools:addPattern(cliType, rule)` | Append a rule |
| `tools:updatePattern(cliType, index, rule)` | Replace a rule by index |
| `tools:removePattern(cliType, index)` | Delete a rule by index |
| `pattern:cancelSchedule(sessionId)` | Cancel the session's pending resume |

Rules are addressed by **index**, matching their array position in the profile YAML
and the `ruleIndex` reported in events.

## UI

A session with a pending schedule shows a **⏰ `HH:mm` [×]** chip on its session
card. The chip exists because an unattended resume that the user has forgotten about
is a surprise — it makes the deferred action visible and one click cancellable
(`pattern:cancelSchedule`). Rule CRUD lives in the Settings tools editor.

## Distinct from

- **StateDetector** — also scans PTY output, but classifies session *state*
  (`AIAGENT-*` keywords, activity timing). PatternMatcher runs *after* it and takes
  actions instead of setting state.
- **Scheduled Tasks** — user-created, calendar/cron-driven task runs. Pattern
  schedules are *reactive*: created only because the CLI said something.
