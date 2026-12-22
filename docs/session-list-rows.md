# Session list rows

A row answers three questions at a glance: which session, is it busy, does it
want me. Everything else is one hover or one click away. The list used to answer
all of it at once (a state button, six badges, a centred status strip, an inline
notification stack, a scrolling marquee), so on a busy screen nothing stood out.
The rules below keep the row to two lines; nothing was deleted, only moved.

```mermaid
graph TB
  subgraph Row
    L1["Line 1: dot, name, at most 2 chips, one status icon, ETA or age"]
    L2["Line 2: mission, else terminal title (up to three lines, then ellipsis); selected row ends it with the +N chips, working plan, prompt timer"]
  end
  H["Hover / keyboard / gamepad focus: state, 🔗, 📝, ⋮, ✕"] -.floats over line 1.-> L1
  T["Row tooltip: state, every status, folded chips, plan, timers"] -.hover.-> Row
```

## Rules

- **At most two chips on line 1.** They are ranked: 🔔 notifications, unread
  Chat (`N new`), scheduled resume, todos, 🔥 subagents, 🔁 loop, 📄 artifacts
  (`planRowChips` in `renderer/session-row.ts`). When more apply, the last slot
  becomes `+N` rather than another chip, so a busy row is visibly "more", not
  wider. The folded ones are listed in the `+N` tooltip and rendered in full at
  the end of the selected row's line 2, so a click target such as 📄 is never
  lost. There is no third line: every row is two lines, selected or not, titled
  or not (an untitled row keeps an empty line 2), so the list never jumps as
  the selection moves.
- **One status icon.** ❄️ frozen, 🔒 locked, 🕒 scheduled task, ⏰ keep-warm,
  most important first (`rowStatusIcons`). A frozen row takes no input at all,
  which outranks a lock; the tooltip lists every one that applies.
- **Notifications are a 🔔N chip.** The carousel opens on a click of the chip
  and closes with it, or by itself once the last notification is dismissed. It
  no longer sits inline, because an `notify_user` message used to double the
  height of its row and push the others off screen. The chip flashes with the
  row under [flash attention](flash-attention.md), and a 📝 note still tints the
  row blue until dismissed.
- **Actions only on hover or focus.** The state button (icon only), 🔗, 📝, ⋮
  and ✕ float over the right end of line 1, so revealing them never moves the
  row. Keyboard focus inside the row, the gamepad cursor (`focused`), an open
  state dropdown and an open session menu all pin them visible. The gamepad
  columns are unchanged: 1 state, 2 kebab, 3 close. ✕ stays disabled on a
  locked session.
- **Line 2 wraps to at most three lines.** Mission when set, else the CLI's terminal
  title, with the full text as tooltip (`SessionMetaText.vue`, shared with the
  Factory pane's member rows). It does not scroll: a marquee on every
  row of a list makes the whole list restless. A non-idle session state shows
  as a small flag at the start of the line, so sorting by state stays legible.
  The terminal title is tracked by main from PTY output (`SessionInfo.title`),
  not read from an xterm: a CLI announces it once, so a view created later (a
  session moved to a grid window and back) would otherwise show no line 2.
- **One time slot.** The ETA when one is set, else the time since the last
  prompt; the other is in the row tooltip.
- **Groups are one slim line.** `▾ name` expanded, `▸ name (n)` collapsed
  (the count matters only when the rows that would show it are hidden). The
  per-member activity dots appear on collapsed headers only, and rename/close
  on hover. `(n)` counts visible members; the tooltip says how many are hidden.
- **Hidden sessions are one footer link** (`Show hidden (N)` / `Hide hidden (N)`)
  under the list, not a toolbar button. `N` counts every hidden local session,
  the active one included, because excluding it made "my only hidden session is
  active" read as nothing hidden and the link vanished with no way back.

## Responsive preview column

A row is two cells: the **info cell** (everything above) and a **preview cell**
(the PTY tail, see [session-list-previews.md](session-list-previews.md)).

```mermaid
graph LR
  subgraph "Wide list (>= setting, default 420px): the row is the full list width"
    I["info cell<br/>margin-left = depth x 12px"] --- P["preview cell<br/>46% of the row, same left edge on every row"]
  end
  subgraph "Compact list (< setting)"
    I2["info cell only"]
  end
```

- **The list's own width decides, not the window's.** SessionList measures its own
  box (ResizeObserver) against the *Show preview from* setting (Settings → Session
  List, default 420px) and renders no preview cell below it. The same list lives in
  a dock pane, a pop-out and a phone-width peer view, and each resizes
  independently of the window, so a window breakpoint would be wrong in all of them.
- **The active ring wraps the whole row.** The selected session's accent ring and
  glow are drawn on the row (info + preview cells), indented only by its depth.
- **Previews are aligned on purpose.** Every row's preview cell has the same left
  edge and the same width, whatever the row's nesting. The cell is a *sibling* of
  the info cell, sized as a share of the **row** (`--session-preview-width`,
  46%), and the row is the same width everywhere; indentation is a margin on the
  info cell alone, so it can only shrink the info side. A column of
  previews that wanders with the indent cannot be scanned.
- **Height.** The cell is at least N lines tall (the *Preview lines* setting,
  default 3) and stretches to the info cell when that is taller. Off (0) renders
  no cell, so the list stays compact at any width.
- **A squeezed info cell sheds, it does not shrink the name.** The info cell is
  itself a container (`session-row`): below 290px the `^N` shortcut hint hides,
  below 250px the time slot hides too (its times stay in the row tooltip).
- **Rows with nothing to tail keep their cell.** A row with no terminal (a
  peer's unattached session; later a factory manager) passes `previewPlaceholder`
  and gets a quiet dashed cell with that text, so the column stays unbroken.

## Nested rows (`depth`)

`SessionCard` takes `depth` (default 0). It sets `--row-depth` on the row, and
the info cell indents by `depth x --session-row-indent` (12px). `SessionList`
forwards `session.depth` from its group data, so a tree renders by listing rows
in order with their depth, with no change to the preview geometry:

```vue
<SessionCard :depth="2" :preview-source="source" ... />
<SessionCard :depth="3" preview-placeholder="select to preview" ... />
```

`preview-source` reads a row's tail; `preview-placeholder` holds the column for a
row with none. Gamepad and keyboard navigation are unaffected: the row root is
still the single element carrying `data-session-id` and `data-nav-index`, which
focus scrolling and message flights look up.

## Render discipline

A list of dozens of sessions must not repaint every row each second or on every
50 ms `session:updated` batch; that was most of the renderer's idle cost. The
rules, each pinned by `session-list-rerender.test.ts`:

- **The tick is read where time is shown.** `ElapsedClock` (age, last user
  prompt) and `EtaTimer` read the 1 Hz `__tick__` themselves. The list used to
  take ticking text from its parent, so the list re-rendered every second and
  gave every card a new prop. A card is now given timestamps (`session.lastPromptAt`,
  `createdAt`, `lastUserPromptAt`, `eta`), never text that changes.
- **Props are stable references.** `:session` is the session object itself
  (the batcher replaces only the changed row, so every other row keeps its
  identity), empty collections are shared constants, and only the focused row
  receives the gamepad column. Vue then skips every card whose props are equal.
- **Lookups are maps.** A header's per-member ring finds its session through
  `useSessionsById`, not a `find` per dot.
- **Previews skip no-op updates.** `useSessionPreviews` bumps a row only when
  its tail text actually changed, and hands back the same array otherwise.

