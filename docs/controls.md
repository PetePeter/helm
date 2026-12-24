# Controls

Gamepad button and keyboard shortcut mappings.

## Gamepad

| Input | Action |
|-------|--------|
| D-Pad Up/Down | Switch visible sessions (auto-selects terminal) / move through group headers. Hidden sessions are skipped unless shown; the active session stays listed. The pinned **Helm** section is the first stop (it selects the operator's terminal) |
| D-Pad Right | Session card: cycle sub-elements / Group header: no-op — 🗺️ Plans button (col 1) is click-only |
| D-Pad Left | Back one sub-element column |
| Left Stick | Same as D-pad |
| Right Stick | Configurable (default: scroll terminal buffer) |
| A | Configurable binding (tool's binding profile) |
| B | Back to sessions zone / configurable binding (tool's binding profile) |
| X | Configurable binding (tool's binding profile) |
| Y | (planned: cycle terminal state) |
| Left Trigger | Spawn Claude Code |
| Right Bumper | Spawn Copilot CLI |
| Left / Right Bumper (Quick Spawn focused) | Previous / next machine tab; wraps |
| Back | Open the profile switcher; use D-Pad Up/Down, A to select, and B to close |
| Sandwich/Guide | Focus hub window + show sessions screen |
| Any button bound to `voice-talk` | Hold to talk to Helm (the operator); release sends. The release is honoured from any pane |
| Any button bound to `voice-call` | Start / hang up a hands-free call with Helm (voice-activity detection sends each pause). A press while the mic is still opening cancels. Starting a call brings the Sessions pane (and its Helm section) into view |

### Grid window

The grid window has its own pad controls; which window gets the pad is decided by
OS focus. A focused grid takes every press and the main window ignores the pad
until focus leaves it; with the main window (or another application) focused,
the table above applies unchanged. Full rules: [grid-window.md](grid-window.md#gamepad).

| Input | Tile cursor (no tile has the keyboard) | Focused tile (it has the keyboard) |
|-------|----------------------------------------|------------------------------------|
| D-Pad / Left Stick | Move the cursor between tiles on the page | The session's CLI-type binding |
| A | Give the cursor tile the keyboard (a placeholder takes its session back) | The session's binding |
| B | Nothing | Give the keyboard up, cursor back on that tile |
| LB / RB | Previous / next page | The session's binding |
| Y | Maximise / restore the cursor tile | The session's binding |
| X | Hide the cursor tile (never the last shown one) | The session's binding |
| Triggers, Back, Sandwich | Nothing (no spawning from a grid) | The session's binding |

### Session card columns

D-pad Right walks a focused session card's buttons; **A** activates the one you
are on.

| Column | Button | A does |
|--------|--------|--------|
| 0 | the card itself | falls through to the configured binding |
| 1 | state | open the state dropdown |
| 2 | ⋮ | open the session actions menu |
| 3 | ✕ | close (confirmation) |

A locked session shows 🔒 and its ✕ is disabled; closing is refused in the main
process too, so MCP, group close, and force restart all bounce off it.
The same flag the `session_set_locked` MCP tool writes.

## Pointer

| Input | Action |
|-------|--------|
| Mouse wheel over the local Session List | Move one visible row per notch using the same navigation as D-pad Up/Down; small touchpad deltas accumulate. The focused row stays in view and session rows are auto-selected. A [huddle](plan-chat.md#a-huddle-in-the-session-list) is one stop and is not opened by passing it: A, Enter or a click does that |

## Keyboard

| Input | Action |
|-------|--------|
| Ctrl+Tab | Next terminal tab |
| Ctrl+Shift+Tab | Previous terminal tab |
| Ctrl+Shift+T | Focus the Terminal pane |
| Ctrl+Shift+G | Open or focus the Walkthrough pane |
| Ctrl+Shift+J | Focus the Chat pane and its composer; while Chat stays active, session changes return focus to the composer |
| Ctrl+Shift+M | Focus the Memories pane |
| Ctrl+Shift+P | Open/focus the Plans pane for the active session folder |
| Ctrl+Shift+S | Focus the Sessions pane |
| Ctrl+Shift+A | Show/focus the Artifacts pane; never toggles it |
| Ctrl+Shift+Y | Show/focus the Factory pane (the New factory form when none exists) |
| PgUp / PgDn | Chat pane: page the thread, also while typing in the composer |
| Ctrl+Home / Ctrl+End | Chat pane: jump to the oldest / newest message, also while typing; plain Home/End do the same when focus is outside the composer |
| Ctrl+Shift+<pane letter> twice (within 500 ms) | Collapse that pane's tab group, like double-clicking its tab |
| Ctrl+Shift+N | Open the machine-first Quick Spawn picker |
| Ctrl+Shift+W | Close the active session; works while typing and with Terminal hidden. Does nothing while the Session List has a huddle selected |
| Ctrl+Shift+R | Rename the active session; works while typing |
| Ctrl+Shift+B | Clear notifications for the active session; works while typing |
| Ctrl+Tab / Ctrl+Shift+Tab | Cycle the selected session forward/back (also from inside a text field). Moves the session spine only — the focused pane stays put and re-points at the new session |
| Arrow keys | Navigate the focused pane (mapped to D-pad equivalents). In Quick Spawn, left/right cycle machine tabs while a tab has focus; in the modal they cycle tabs directly. xterm owns arrows when the keystroke lands in it |
| Enter | Mapped to A button |
| Escape | Focused terminal: ESC protection (see below), else ESC to the PTY. Any other pane: the pane's own business (mapped to B button) |
| Delete | Mapped to X button |
| F5 | Mapped to Y button |
| Ctrl+V | Focused terminal: managed paste to PTY stdin (bracketed-paste framing, chunking). Focused Artifacts pane: creates a new artifact from the clipboard |
| Ctrl+G | Jump to the active session's Draft pane, caret in the pad. Works from anywhere, including while typing in a field |
| Ctrl+Shift+&lt;letter&gt; | Focus a dock pane from anywhere, text fields included: T terminal, J Chat, P plans, M memories, L timesheet, S sessions, H scheduler, Q quick spawn, F projects, A artifacts, D draft, K todos. Tabs show a shortcut chip and tooltip. Shared keys cycle matching panes in registry order; focus outside the set starts at the first |
| Ctrl+1-9, Ctrl+0 | Jump directly to the Nth visible session in sidebar order (badge: `^n`) |
| Alt+1-9, Alt+0 | Fire the Nth chip bar quick-action for the active session (badge: `⌥n`; 0 is slot 10) |
| Ctrl+Shift+Space | Talk to Helm: press to start, press again to send (a toggle — the router is keydown-only and key repeat makes a keyboard hold unreliable). Works while typing; a modal blocks it like the other workspace keys |
| Tab / Shift+Tab (selection-mode modal) | Cycle buttons in close-confirm, context-menu, or quick-spawn |

Global shortcuts with an editable-field opt-in still work while typing in Chat,
Draft and search fields, including session actions and the voice toggle. A modal
owns keyboard input ahead of global shortcuts.
The artifact iframe forwards Ctrl/Alt/Meta keydowns while focused, except
Ctrl/Cmd+C, Ctrl/Cmd+A and Ctrl/Cmd+F, which stay in the artifact. The keyboard
router handles only shortcuts with a registered action. The grid window
registers only Ctrl+Shift+W (close the focused tile's session) and its zoom chords; see [grid-window.md](grid-window.md). See the [focus-context matrix](keyboard-routing.md#shortcut-focus-context-matrix).

## Android hardware keyboard

The Android workspace follows the desktop map for session navigation and actions, with mobile-specific tab keys. Talk to Helm stays desktop-only; hold the configurable PTT key (Alt+Space by default) to speak to the selected session.

| Input | Android action |
|-------|----------------|
| Ctrl+Tab / Ctrl+Shift+Tab | Cycle sessions forward/back |
| Ctrl+1–9, Ctrl+0 | Select sessions 1–10 |
| Alt+1–9, Alt+0 | Run action-bar actions 1–10 |
| Ctrl+Shift+J / A / P | Switch to Chat / Artifacts / Plans |
| Ctrl+Shift+S / K | Focus Sessions / Todos |
| Ctrl+Shift+N / R / W | Spawn / rename / close a session |
| Enter / Ctrl+Enter | Add a composer newline / send the message |
| Escape | Stop the selected session when no menu or dialog is open |
| Hold Alt+Space | Push-to-talk; release to mute |

Ctrl+Space, Ctrl+Shift+Space, and Meta-modified combinations are not consumed by the mobile key map.

## Keyboard Ownership

Keyboard input is routed by a single capture-phase listener with an explicitly
declared precedence chain — `modal` > `global` > `pane` > `terminal`. Each screen
registers its own handlers and decides whether it is eligible, asking whether it
is **focused** (keys that send input) or **visible** (keys that render over a
pane). See [docs/keyboard-routing.md](keyboard-routing.md).

## ESC Protection

For CLI types with the setting armed, Escape in a focused terminal does **not**
go straight to the PTY — an accidental interrupt is expensive mid-run. The first
Escape raises a confirmation dialog instead; the interrupt is sent only if you
confirm.

| Input | Action |
|-------|--------|
| Escape (first press) | Raise the protection dialog. Nothing reaches the PTY |
| Escape / B (dialog open) | Confirm — ESC goes through to the PTY, dialog closes |
| Any other key (dialog open) | Dismiss. The interrupt is **not** sent |

Both routes converge on one handler, so the keyboard Escape and the gamepad B
button behave identically. The dialog owns its own confirmation: once it is up
it holds modal scope, which by design gates the terminal handlers out entirely
(see [keyboard-routing.md](keyboard-routing.md#modal-ownership-is-two-part)).

## Directory Picker (new session)

When the spawn dirs carry project metadata, the picker is master/detail: projects on the left, the focused project's dirs on the right (Main first, ungrouped dirs under a trailing **Other**). Without project metadata it is a single dir list. Grouping lives in `renderer/utils/dir-picker-model.ts` so a future one-step spawn sheet can reuse it.

The CLI and directory picker modals each have a search field. Search matches CLI names/ids, project names, directory names and full paths without regard to case. A project-name match keeps that project's directories; a directory/path match narrows the visible rows. The search field gets focus when the modal opens, and keyboard arrows or the gamepad navigate the filtered results. The same search behavior applies when scheduled-task pickers reuse these modals. No matches show an empty state.

```mermaid
stateDiagram-v2
    [*] --> Projects: no preselected dir
    [*] --> Dirs: preselected dir (opens on its project)
    Projects --> Dirs: A / Right
    Dirs --> Projects: B / Left
    Dirs --> [*]: A (spawn) / digit
    Projects --> [*]: B (cancel) / digit
```

Up/Down moves within the active pane; moving between projects resets dir focus. Digits `1`–`0` pick a dir of the focused project from either pane.

## Navigation Priority Chain

When a button is pressed, the navigation system checks handlers in this order:

1. Sandwich button (always → sessions screen)
2. Directory picker modal
3. Binding editor modal
4. Form modal (A/B only)
5. Close confirmation modal (Arrow keys + Tab/Shift+Tab for button cycling)
6. Quick-spawn picker
7. Item editor panel (plan / context; D-pad/A/B field navigation)
8. Context menu (Arrow keys + Tab/Shift+Tab for button cycling)
9. Screen-specific routing (sessions / settings — inside settings, `SettingsScreen` owns ◀▶ panes, ▲▼, A, B-back and LB/RB sub-tabs; see [settings.md](settings.md))
    - **Sessions case:** Plan screen overlay (when visible, B exits) → Session/spawn navigation
    - **Other dock panes:** the pane's registered pad handler (`registerPanePadHandler`), if any, then the generic walk: D-pad steps through `.focusable` in DOM order, A clicks the focused one
10. Config binding fallback (the active tool's binding profile)

The first handler that returns `true` (consumed) stops the chain.

## Factory Floor

The Factory pane registers a pad handler, so its D-pad moves in two dimensions instead of the flat focus order. Everything else (A, B, X, Y) stays on the generic pane path, and X/Y stay pane-local.

| Input | Action |
|-------|--------|
| D-Pad Up/Down | Next row: header (switcher, ＋ New factory, Pause, Settings) → ask banner → factory managers → sequence picker (one row, Left/Right between them) → one row per lane → attached sessions → rail (live asks, Settled toggle) → event log toggle. Keeps the board column where the target lane has one, else the nearest to its left. Up from the top lane reaches the header. Edges hold, no wrap |
| D-Pad Left/Right | Along the row. In a lane: SM row → Queued → Done → In progress → Review → Ready cards; empty columns are skipped, cards in column order |
| A | Clicks the focused stop: a card or member row opens its primary view (FM/SM → Chat, others → terminal); Queued / Done open plan mode; the log toggle expands or collapses the event log |

Focus on a card shows its terminal preview. The board scrolls to keep focus in view on both axes, clear of the sticky SM column. While the Settings or New factory form is open the D-pad uses the generic walk. "🏭 New factory…" in the session menu (A on a row, or the terminal menu) opens the New factory form. See [factory-pane.md](factory-pane.md#gamepad).

## Draft

Prompt memos, the prompt-template picker and the Ctrl+G Prompt Editor popup were removed: three places to compose a prompt became one, the session's [Draft pane](draft.md) — a plain pad (also writable by the session's LLM) with **Send** / Ctrl+Enter. Ctrl+G now just jumps there. It has no gamepad binding.

## Directory Plans

The 🗺️ Plans button on group headers (column 1, click only) opens the plan canvas for that directory. The plan screen is an overlay inside `#mainArea`, not a separate screen — it's checked via `isPlanScreenVisible()` within the sessions case of the navigation router.

### Plan Screen Controls

| Input | Action |
|-------|--------|
| Click on node | Select node → open bottom editor panel |
| Click on arrow | Remove that dependency edge |
| Click + drag canvas | Pan (viewBox-based) |
| Mouse wheel | Zoom in/out |
| Ctrl+N | Add new node |
| Escape | Close plan screen (when editor is not open) |
| ← Back button | Exit plan screen |
| D-Pad Left/Right | Move between layers (closest-Y selection) |
| D-Pad Up/Down | Move within a layer |
| A (gamepad) | Open editor for selected node |
| X (gamepad) | Delete selected node |
| Y (gamepad) | Add new node |
| B (gamepad) | Exit plan screen |

Keyboard and clipboard paste are blocked while the plan screen is visible (`.plan-screen.visible` guard in paste-handler).

### Plan And Draft Editor Shortcuts

| Input | Action |
|-------|--------|
| Ctrl+S | Save and close the current draft/plan editor |
| Ctrl+Enter | Save and close the current draft/plan editor |
| Ctrl+N | Save current draft/plan item and create a new one |
| Escape | Cancel using the same close path as the visible Cancel action |

### Prompt Editor Modal

| Input | Action |
|-------|--------|
| Ctrl+Enter | Send the current textarea content to the active session |
| Escape | Close the prompt editor modal |
