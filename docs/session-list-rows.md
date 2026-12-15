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
    L2["Line 2: mission, else terminal title (one line, ellipsis)"]
    L3["Line 3, selected row only: chips folded into +N, working plan, prompt timer"]
  end
  H["Hover / keyboard / gamepad focus: state, 🔗, 📝, ⋮, ✕"] -.floats over line 1.-> L1
  T["Row tooltip: state, every status, folded chips, plan, timers"] -.hover.-> Row
```

## Rules

- **At most two chips on line 1.** They are ranked: 🔔 notifications, unread
  Chat (`N new`), scheduled resume, todos, 🔥 subagents, 🔁 loop, 📄 artifacts
  (`planRowChips` in `renderer/session-row.ts`). When more apply, the last slot
  becomes `+N` rather than another chip, so a busy row is visibly "more", not
  wider. The folded ones are listed in the `+N` tooltip and rendered in full on
  the selected row's third line, so a click target such as 📄 is never lost.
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
- **Line 2 is one clipped line.** Mission when set, else the CLI's terminal
  title, with the full text as tooltip. It does not scroll: a marquee on every
  row of a list makes the whole list restless. A non-idle session state shows
  as a small flag at the start of the line, so sorting by state stays legible.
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
