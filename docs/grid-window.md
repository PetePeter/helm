# Grid window

A plain OS window that shows several sessions' terminals at once as tiles. It
replaces the old per-session terminal pop-out ("Snap Out"). Desktop only: the
phone gets nothing and no mobile protocol changes.

The planner and memory pop-outs are different features and are untouched.

## One place only

A session's terminal is in the main window **or** in exactly one grid tile,
never both. Main owns that decision; the renderers follow it.

```mermaid
flowchart LR
    subgraph Main["Main process"]
        REG["GridRegistry<br/>placement: main vs grid N"]
        CTL["GridController<br/>PTY ownership handshake"]
        WM["WindowManager<br/>session → window (routes pty:data)"]
        REG --- CTL --> WM
    end
    subgraph MainWin["Main window"]
        LIST["Session list<br/>select · Open grid"]
        TM["TerminalManager (xterm per session)"]
        PH["Placeholder pane / dashed row + Grid N pill"]
    end
    subgraph GridWin["Grid window (one per grid)"]
        HOST["GridTerminalHost (xterm per placed session)"]
        UI["Chips · tiles · pager · HUD"]
    end
    LIST -->|grid:open ids| CTL
    CTL -->|grid:changed snapshot| MainWin
    CTL -->|grid:changed snapshot| GridWin
    WM -->|pty:data| HOST
    WM -->|pty:data| TM
    HOST -->|terminal:attach → replay| WM
```

| Event | What happens |
|-------|--------------|
| **Open grid** (2+ ticked rows, or *Move to new grid* in the row menu) | Always a **new** window. The sessions move into it; ones already in another grid leave that grid (it closes if it ends up empty). |
| **Send back to main** (tile header button) or **picking the session in the main list** | The terminal returns to the big main terminal. Its grid tile stays as a hatched **placeholder**: *Take it back* returns it, *Remove tile* drops it. |
| **Placeholder tile clicked** | The session comes back from main into the tile. |
| **Main placeholder clicked** | The grid window is raised and the tile focused. |
| **Closing the grid window** | Every session in it returns to main. |
| **A session closes** | Its tile and chip leave at once; the last one closes the window. |

Ctrl+Tab, Ctrl+1..9 (the session slots), the D-pad and the list's mouse wheel in main **skip**
sessions that are currently in a grid (`getOrderedSessionIds`, `stepNavIndex`).
A click on the card (or `navigateToSession`) is what pulls one back.

### Terminal streams

`WindowManager` maps session → window, and that map is what routes `pty:data`
and authorises `pty:write` / `pty:resize` / `terminal:attach`. `GridController`
is the only writer, so there is never a second writer:

1. `place()` assigns the session to the grid window, then broadcasts the snapshot.
2. The main renderer detaches that xterm (buffering output across the gap); the
   grid renderer `terminal:attach`es, builds its xterm from the main-process
   replay, and from then on writes `pty:data` live.
3. On a return the controller unassigns first (output is routed to main at once),
   the grid drops its xterm without a detach call, and the main renderer rebuilds
   its xterm from a fresh replay (`adoptReturnedSession`).

Each placed session keeps one xterm for the life of the grid window, even while
its tile is on another page or hidden (output is queued, like a background tab,
and flushed when it is shown), so scrollback and the CLI's screen mode survive.

**Moves keep full scrollback.** `terminal:attach` replays the raw PTY stream from a
bounded per-session ring in main (`TerminalReplayBuffer`: 2M characters, oldest
chunks dropped, head trimmed to a line, dropped alternate-screen / cursor /
bracketed-paste modes carried forward), not the 500-line text tail. Replays go
through `TerminalView.writeReplay`, which discards xterm's answers to any terminal
queries inside the history so they never reach the live CLI.

**Who may do what.** Every `grid:*` call is checked against the active profile. Only the
main window opens a grid; the main window or the owning grid sends a session back; only
the owning grid takes a placeholder back or drops it. A failed open restores sessions to
the grids that held them.
A tile's PTY size is its tile's fitted size, re-sent after a 250 ms debounce so a
window drag or a zoom burst causes one resize, not dozens.

## The window

Opens on the second monitor when there is one, otherwise the main window's.
Bounds are remembered **per monitor** (`WxH@scale` in `settings.yaml` under
`gridWindows`, with the grid font). Several grids can be open; each keeps the set
it was opened with.

| Area | Notes |
|------|-------|
| Chip bar | One chip per member. Click shows/hides its tile, Shift+click shows only that one, **All** / **None**. Dashed = hidden; `↙` = in main (unclickable until it returns); `p2` = on another page. |
| Tiles | Read-only until focused. A click gives a tile the keyboard (full accent border, glow, tint, *typing* badge). Header: state ring + dot (colour from `state-colors.ts`), name, CLI, ETA, send back / maximise / hide. Double-click the **header** to maximise; double-click in the body stays word-select. |
| Footer | Keyboard owner, the *Tap Ctrl* hint (HUD pill while open), pager (dots up to 7 pages), tiles per page and zoom. |

Nothing can be created from here: no new session, and the row menu's spawning
actions are disabled.

### Tiles per page

Automatic, from the measured terminal cell and the tile area, no cap:

```
cell    = 8x18 css px at 14px (estimateCell)
tileMin = (80 cols x cellW + 24) x (20 rows x cellH + 38)   // 24 = 10 padding/border + 14 xterm scrollbar
cols    = max(1, floor((areaW + gap) / (tileMinW + gap)))   gap = 8
rows    = max(1, floor((areaH + gap) / (tileMinH + gap)))
perPage = cols x rows
```

1080p gives 2x2 and 1440p gives 3x3 at the default 14px. Tiles are never
squeezed below 80x20; a smaller window gets one scrolling minimum-size tile and a
footer warning. Pages are slices of one stable list, so a tile never moves
because of activity.

### Zoom

Grid-only (the main terminal stays 14px): **Ctrl+wheel**, **Ctrl+=**, **Ctrl+-**,
**Ctrl+0** (reset) and **+ / -** inside the HUD. 8-24px; it changes the tile
count, and a toast shows before/after. Remembered per monitor.

### Shortcut HUD

Tap **Ctrl alone** (down and up with no key, click or wheel between; the window
losing focus cancels it) to toggle the HUD. While it is up its keys are the
HUD's (Ctrl chords included) and nothing reaches a terminal:

| Key | Does |
|-----|------|
| Letters in the grid's own shape (QWE/ASD/ZXC for 3 columns, QWER/ASDF/ZXCV for 4, up to 10 columns by 3 rows) | Focus that tile and close the HUD. Positional, so other keyboard layouts keep the shape. |
| `1`-`9` | Toggle chip 1-9 |
| Arrows | Previous / next page |
| `+` `-` | Zoom |
| `Esc` or tap `Ctrl` | Close |

There are **no other action keys** (no Enter, Delete, Backspace, Home or End),
and PageUp/PageDown are never bound: they are terminal input. Outside the HUD,
Ctrl+key passes to the terminal as normal, Ctrl+digit included, except the zoom
chords and Ctrl+Shift+W.

### Closing a session

Ctrl+Shift+W closes the keyboard owner with the same handler as the main window
(`createSessionCloseKeyHandler` in `keyboard/handlers/workspace-keys.ts`) and the
same confirmation dialog.

## Code map

| File | Role |
|------|------|
| `src/session/grid-registry.ts` | Placement state: members, placeholders, exclusive membership. Pure. |
| `src/electron/grid-controller.ts` | Moves sessions between windows and keeps `WindowManager` ownership in step |
| `src/electron/grid-bounds.ts` | Monitor key, saved-bounds resolution, which display a grid opens on |
| `src/electron/ipc/grid-handlers.ts` | Creates the OS windows; `grid:*` IPC |
| `renderer/grid/grid-layout.ts` | Cell estimate, tiles per page, pagination |
| `renderer/grid/grid-hud-keys.ts` | Tile letters, HUD key resolution, Ctrl-tap tracker |
| `renderer/grid/grid-keyboard.ts` | The capture-phase listeners (HUD, zoom chords) |
| `renderer/grid/grid-model.ts` | Which tiles are on the page given hidden/page/zoom/maximised |
| `renderer/grid/grid-terminal-host.ts` | One xterm per placed session, queued off-screen output |
| `renderer/stores/grid.ts` | The window's reactive state |
| `renderer/composables/useGridWindow.ts` | IPC and lifecycle wiring |
| `renderer/components/grid/` | `GridWindow`, `GridChipBar`, `GridTile`, `GridFooter`, `GridHud` |
| `renderer/stores/session-selection.ts`, `components/sidebar/SessionSelectionBar.vue` | Multi-select in the session list |

## Not in the grid window

Gamepad navigation (pad cursor, LB/RB paging) is not wired: the Browser Gamepad
API runs in the main renderer only. See the open questions in the change notes.
