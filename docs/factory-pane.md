# Factory pane

A factory is a group of ordinary Helm sessions working one project towards one
target branch: a factory manager (FM), the sequence managers (SMs) under it, and
their workers and reviewers, plus any ad-hoc session the user attached. The
session list shows a factory as one 🏭 row; this pane is where its members are
read and reached.

The pane is a **view of backend state, not a second owner of it**. It reads one
status object, joins it to the session store the rest of the app already uses,
joins the plans of the factory's sequences, and renders the **board** (see
[Board](#board)). Nothing about a member is stored or decided here.

```mermaid
flowchart LR
    BE[Factory backend] -->|status / onChanged| SRC[factory-source<br/>one adapter, degrades to empty]
    SRC --> ST[useFactories store<br/>selected factory, collapse state]
    ST --> TREE[factory-tree<br/>flatten + join + banner + quota]
    SS[Session store<br/>activity, mission, ETA, quota] --> TREE
    PL[Plans store<br/>per-directory mirror] --> BOARD[factory-board<br/>bands + stages]
    TREE --> BOARD
    BOARD --> PANE[FactoryPane.vue]
    TREE --> PANE
    PANE -->|⌨ / 💬 / row click| NAV[factory-navigator]
    PANE -->|⋮ / right-click| MENU[shared session menu]
    NAV --> SHELL[MainWindowApp<br/>activate session + dock pane]
    ST -->|first factory appears| REG[useFactoryPane<br/>register + dock the tab]
    SESS[Session list row] -->|openFactoryPane id| NAV
    PANE -->|⚙ Settings: update id patch| SRC
```

## Why it is built this way

**One adapter.** `renderer/factory/factory-source.ts` is the only code that
talks to the backend: `factoryClient.factoryStatus` / `factoryClient.factoryUpdate`
and the `factory:changed` push via `eventsClient.onFactoryChanged`, which always
carries the full `FactoryStatus`. The types are the backend's
(`src/types/factory.ts`); the renderer does not re-validate them. A failed read
shows an empty pane; a rejected update shows the backend's reason with Electron's
IPC prefix stripped. `tests/factory-preload-contract.test.ts` pins the method
names to `PRELOAD_API_DOMAINS`.

**Members stay ordinary sessions.** A factory-specific menu would force a choice
between hiding session actions and duplicating them, and both rot. Instead every
row's ⋮ button and right-click call the same `showSessionMenu` the session list
uses, so compact, quick compact, clear, export, skills, keep-warm, rename and the
rest are all there, and nothing factory-specific can hide or disable them. The
activity dot is the session row's own `ContextRing`, so its colours come from
`state-colors.ts` (invariant 8) and its hover card shows context usage too.

**Managers talk in Chat, workers work in the terminal.** FM and SM rows open the
Chat view when clicked, never the terminal: a manager's terminal is noise, and
the user's conversation with it happens in Chat. Workers, reviewers and ad-hoc
rows open the terminal. Every row also has ⌨ and 💬 for the other view. The
role-to-behaviour table lives in `factory-roles.ts`; an unknown role renders as
ad-hoc so a backend that grows a new role never makes a member vanish.

**A pending question is a banner, and it points at the asker.** When the backend
reports `pending`, the banner names who is asking and what, and opens *that*
session's Chat. The asker is named from the live session, else from the tree,
else from its role, so the question stays answerable even if the asker dropped
out of the member list between two pushes. If the asker's session is gone the
banner is disabled and says "asker not running" rather than opening nothing.

**Every ask is in the rail; the answer is in Chat.** The banner shows only the
oldest ask, so a right-hand rail lists all open asks (who, role tag, question,
age), oldest first, each opening its asker's Chat; below them a collapsed
"Settled (n)" list shows recent settled asks newest first, with the manager's
note of the answer. There is no answer box: answering in Chat keeps one
conversation per manager. The rail, the banner and the band highlight all read
asks through `factory-tree.ts` (`selectAskRail`, `selectPendingBanner`,
`askingSessionIds`, sharing one row builder), so they cannot disagree. The rail
is hidden while nothing was ever asked.

**Pause holds new work, not running work.** The header's Pause/Resume toggle
calls `factorySetPaused`; while paused the backend refuses `factory_spawn` and
`factory_merge`, but running workers carry on. It is separate from the quota cap.
A press shows the state main confirmed and re-reads the status, without waiting for
the `factory:changed` push, which can be late or lost. A refused press, or one with no
answer in 10 seconds, shows its reason under the header; the button then works again.

**The quota cap is computed once, in main.** `FactoryNode.cap` comes from
`session/quota-cap.ts`, the same verdict `factory_spawn` obeys, taken over every
account the factory's members bill to; the most restrictive wins. The renderer
only formats it (`factoryCapView`), never re-derives thresholds. There is no override.

```mermaid
graph LR
    L[QuotaLedger<br/>reading per account] --> V[quotaCapVerdict]
    V --> SP[factory_spawn refuses]
    V --> C[factoryCapOf → worstFactoryCap<br/>FactoryNode.cap]
    C --> P[header pill + cap banner]
```

| `cap.state` | Means | Shows |
|---|---|---|
| `ok` | current reading under both caps (or no subscription account) | nothing |
| `winding` | an account is at weekly ≥ 85% or 5h ≥ 90%: no new spawns, running workers finish | error pill + banner with the reason and when the window resets (`resumesAt`) |
| `stale` | no current reading (stale, reset, or never reported): 1 worker at a time | warn pill + banner with the reason |

**The tab always exists, even with no factory.** `useFactoryPane` registers the
dynamic pane `factory:main` (titled `🏭 <name>`, `🏭 New factory` while the New
factory form is open with no factory yet, else `🏭 Factory` over the empty state
and its New factory button) and docks it once. Without it a mouse user on a fresh
install (no session for the session menu, no pad for the context button) had no
way to start a factory. A tab the user closes is listed as closed in the View
menu and stays closed until reopened. The id is
namespaced because a persisted layout may name the pane before the first status
arrives, and the dock only accepts such an id when it is namespaced. A pane the
user closed is not reopened by a later status push; `openFactoryPane` restores it.

**Navigation goes through the shell.** The pane cannot activate dock panes or
switch terminals itself. `MainWindowApp` installs a navigator once
(`installFactoryNavigator`); the pane and `openFactoryPane(factoryId)` call it.
Opening a terminal switches the session first and the pane last, because the
session switch dismisses overlays and would undo a pane already shown. Opening
Chat only needs the active session to change, so it never touches the terminal.

## Behaviour

| Area | Rule |
|------|------|
| Header | Name (a switcher when several factories exist), ＋ New factory, target branch, `workers/max`, push on/off, "n ready to start" (`readyCount`: plans that can be started now, not plans awaiting merge), quota meters, Pause/Resume toggle, ⚙ Settings; a "⏸ Paused by you" pill while `paused`; a quota cap pill while `cap.state` is not `ok` |
| Quota meters | Freshest 5h and weekly reading per CLI type among the factory's members; stale readings ignored like the session ring; amber/red thresholds shared with the ring |
| Body | The FM row, the **sequence picker** (one `＋ title done/total` button per open project sequence the factory does not build yet — not listed, no SM lane, not finished; A hands it over via `factory:add-sequence`, the same path as `factory_add_sequence`, and its manager is told), then the [board](#board). The user picks sequences, never loose plans: sequence-less plans stay the factory manager's intake (factory_status) and are not shown here; the asks rail on the right while any ask is open or settled |
| Row | Activity dot, role tag (FM/SM/W/R/ADHOC), name, branch, mission line, ETA, ⌨ 💬 ⋮ (the plan id sits in the card head, never twice) |
| Session gone | A member whose session is not in the store is dimmed, grey and "not running"; it has no actions because there is nothing to act on |
| New factory | "＋ New factory" next to the name/switcher, the empty state's button, the session list's "＋ New factory" (beside "＋ New Group"), and the session menu's "🏭 New factory…" (right after New Session) all call `openNewFactory(projectId)`. See [New factory](#new-factory) |
| Settings | Name, target branch, max workers (1 to `MAX_FACTORY_WORKERS`, imported from `src/types/factory.ts`), push. Only changed fields are sent, after local checks; the backend's refusal is shown without Electron's "Error invoking remote method" wrapper |
| Gamepad / keyboard | The row is the one D-pad stop; Enter and Space on it open it. Its ⌨ 💬 ⋮ buttons join the focus order only while focus is inside the row, so a full floor is one stop per row. The pane takes initial focus on an openable pending banner, else the first row |

## New factory

The settings form doubles as the create form: without a `factory` prop,
`FactorySettingsForm` asks for the project (default: the session the menu was
opened on, else the active session's), name, target branch (default: the
project checkout's current branch, `factory:current-branch`, until the user
picks one from the local branches, `factory:branches`; the last entry, **＋ New
branch…**, shows a name box behind a fixed `feature/` prefix, and Create first makes
`feature/<name>` at HEAD with `factory:create-branch` — local only, never checked
out or pushed; an invalid or existing name is refused on the field), max workers and push (default: on only when the checkout has a git
remote, `factory:has-remote`, until the user sets the box; both defaults are
asked once per chosen project, not on every render), plus a **Factory manager**
section: the tool (default: the first tool that fully enforces the factory
manager role, `defaultManagerTool`, else the first tool, until the user picks one;
each option shows the Full/Partial/None level the Role picker shows, from the
same `useRolePicker` + `roleLevelOn`) and an optional first instruction (the goal,
sent as the manager's first prompt). A tool that enforces the factory manager
role only partly or not at all shows the Role picker's warning box text
(`rolePickerWarning`); like the Role picker, it warns and never blocks.

Create is two calls through one adapter (`factory-source.ts` `create`):

```mermaid
sequenceDiagram
    participant F as New factory form
    participant S as useFactories.create
    participant M as main
    F->>S: buildFactoryCreate(draft) (same field rules as Settings)
    S->>M: factory:create
    M-->>S: factory id
    S->>M: session:create-with-role {roleId: factory-manager, factoryId}
    Note over M: HelmControlService.createSession, the path session_create takes;<br/>the manager is named "FM <factory name>"
    M-->>S: session id (+ roleWarning)
    S->>S: refresh, select the new factory, close the form
```

If the manager fails to start, the factory is kept and selected, and the form
says so ("The factory was created, but its manager did not start: …"): the
factory exists and the user can retry from the session menu. Every field and
button is a `.focusable` control, and the floor's D-pad handler declines while
the form is open, so the pad walks the form linearly like Settings.

## Board

The pane body is the factory floor: one **band per sequence manager**, one
**column per live stage**, one **card per piece of live work**. It is built from
existing data only — the FactoryNode plus the plans store — by the pure
`buildFactoryBoard`.

**Bands.** A band is an SM, in tree order, keyed by its session id. Its sequence
fills it once one of its subtree's plans names one; an SM with no plan yet still
gets its band (head plus empty cells). A sequence handed to the factory
(`sequenceIds`) that no SM runs yet gets a band after them, keyed `seq:<id>`,
with "Waiting for a sequence manager" in place of the SM row. Any other
sequence gets no band.

**Which plans.** Every plan of a sequence that some member's plan belongs to
(`selectFactoryPlans`); sequence-less plans, suggestions and unrelated project
plans never appear. The renderer's plans store mirrors the directories of the
plans members hold (`trackPlans`), with one `plan:changed` subscription for the
whole mirror; the board only selects from it.

**Stage** is derived from the Helm plan status plus who holds the plan:

| Plan status | Holder | Where it shows |
|-------------|--------|----------------|
| `done` | a worker still holds it, no merge recorded for the plan | Ready to merge column |
| `done` | nobody, or the merge log has the plan | the head's **Done n** counter |
| `review`, or any | a reviewer | Review column |
| `coding`, or any | a worker | In progress column |
| `planning` / `ready` / `blocked` | nobody | the head's **Queued n** counter |
| — | a worker with no plan | In progress, titled by the session (live work is never hidden) |

A finished worker holds its slot until merged. The factory's merge log
(`FactoryNode.merges`, written by `factory_merge`, see
[software-factory.md](software-factory.md)) moves a plan from Ready to merge to Done.
`recentMerges(factory, limit)` is the pure read for the rail's **Recent merges**
section (below the asks; the rail shows when there are asks or merges): newest
first, `from → into`, short sha, age, and the push state as a badge: `pushed` /
`push off` neutral, `local` accent, `push failed` warn with the error in its title,
and a `conflict` entry as an error badge with its files (no sha).
`selectPushFailure` drives the header's **Push failed** banner (count of merges not on
the remote, latest reason in its title). There is no Retry: a failed push is the
factory manager's to fix (`factory_push`). An open conflict marks the plan's card
(`BoardCard.conflict`) or, for a sequence manager's branch, its lane head
(`BoardLane.conflict`) with a **Conflict** badge, until the branch lands.

```mermaid
flowchart LR
    Q[Queued n<br/>head counter] --> IP[In progress] --> R[Review] --> RM[Ready to merge] --> D[Done n<br/>head counter]
```

| Area | Rule |
|------|------|
| Head cell | Sequence title (the SM's name until a sequence is known), done/total with a progress bar, the SM row, the **Queued n** / **Done n** counters, and the ✕. **Sticky** while the board scrolls sideways |
| Counters | Open Helm's existing plan mode (`showPlanScreen`) on the band's plans directory. Plan mode has no sequence filter, so it opens unfiltered; disabled until the band's directory is known |
| ✕ | On every band whose sequence is on the factory's list (`BoardLane.removable`). Asks once, then takes the sequence off the factory: [software-factory.md](software-factory.md), Removing a sequence. It is the last stop of the head, so up/down lands on it only when the band has no other stop |
| Ask | Every SM with an open ask in `factory.asks` (one per manager, read through `askingSessionIds`) gets an amber border and tint on its **head cell only**, plus the ASK badge; the band itself is not highlighted |
| Card | Plan id, title, Blocked / Done badge, and the holder as an ordinary member row (ring, ETA, mission, ⌨ 💬 ⋮). A reviewer is shown over the worker in Review |
| Preview | Hidden by default. The holder's terminal tail (the shared `SessionPreview`) appears on hover, and while focus is inside the card so the gamepad gets it too (`cardPreviewVisible`). It is an overlay below the card, so the lane never reflows |
| Cells | `FactoryStageCell` is the one place a lane × stage cell renders; every card shows, uncapped, and bands grow to fit |
| Scrolling | One scroll panel for the whole board, both ways; no per-band or per-cell scrolling. Columns never squash below a readable minimum (`boardGridColumns`: 220px head, 200px per stage) |
| Attached | Ad hoc roots, listed under the bands |
| Empty | "Nothing on the floor yet" when there are no bands and nothing attached |
| All merged | A banner once there is work and all of it is done |
| Opening a member | `memberPrimaryView` (factory-roles) is the one rule — FM/SM → Chat, others → terminal — shared by the tree row, the board card and the Session List's `sessionPrimaryView` |

## Gamepad

The dock's generic pane input walks `.focusable` in DOM order, which cannot tell a
lane from a column. The pane registers a handler with the generic
`registerPanePadHandler` registry; the input router asks it first and keeps the
linear walk for every button it declines, so there is still one pane-input path.

```mermaid
flowchart TB
    BTN[pad button] --> R[useInputRouter generic pane path]
    R --> H{pane pad handler?}
    H -->|D-pad, settings closed| N[nextFloorStop over floorRows] --> F[focus + reveal stop]
    H -->|declined: A, B, X, Y| L[linear walk / A clicks the focused stop]
```

`factory-floor-nav.ts` is pure: `floorRows` turns the board model into rows of
stops (header: switcher, ＋ New factory, Pause, Settings; banner, managers, the sequence picker as one row, one row per lane, attached, rail, log toggle), and
`nextFloorStop` moves over them. Stops are named by `floorFocusId`, the same helper
the templates use for `data-focus-id`, so model and DOM cannot drift. Disabled
controls (an unopenable banner, Queued/Done without a plans directory, an ask whose
asker is gone) and ownerless cards are not stops. Full map: [controls.md](controls.md#factory-floor).

## Event log

A ticker line at the foot of the pane: `▴ Log (n)` plus the three newest events;
the toggle expands the full list (newest first, capped at `EVENTS_KEPT` = 30). Rows
are display only; the toggle is the one pad stop (`floorFocusId.log`, the floor's
last row). A row's longer story (a refusal's reason, a push error) is its tooltip.
Kind tags come from one map, `EVENT_TAG` in `factory-board.ts`, as Badge tones.

Nothing is recorded twice. Half the log is already on record and is derived by
`factoryEvents` (`src/session/factory-event-log.ts`) when `factory_status` is built;
only kinds with no other home are stored in `Factory.events` (persisted, a
malformed entry drops alone), each at one point:

```mermaid
flowchart LR
    subgraph derived["Derived (factoryEvents)"]
      M[merges] --> MG[merge / conflict]
      A[asks, settledAsks] --> AS[ask / settle]
    end
    subgraph stored["Factory.events ring"]
      SP[setPaused, on change] --> PR[pause / resume]
      SF[settleFailedPushes] --> RT[pushRetry]
      SPW[factory spawn] --> S[spawn]
      SEAL[assertVerdict, seal refusal] --> SB[sealBlock]
      CG[refuseClose, close gate] --> CR[closeRefused]
    end
    derived --> NODE[FactoryNode.events, newest first, capped]
    stored --> NODE
```

The close gate records in `refuseClose`, which every close path enforces;
`closeBlock` stays a pure query, so asking it never logs a refusal. The quota cap
is not logged: it is computed on read, so it has no transition point, and the cap
pill and banner already show it.

## Opening a factory from elsewhere

```ts
import { openFactoryPane } from './factory/factory-navigator';
await openFactoryPane(factoryId); // selects it, then shows (or restores) the tab
await openNewFactory(projectId);   // opens the New factory form, then shows the tab
```

The session list's 🏭 row calls this. It is safe before the shell has installed
its navigator: the selection is recorded and the pane shows it once it opens.

## Files

| File | Role |
|------|------|
| `src/types/factory.ts` | The status contract shared with the backend |
| `renderer/factory/factory-source.ts` | The one backend adapter over the factory preload domain |
| `renderer/factory/factory-tree.ts` | Pure view-model: flatten + collapse, session join, banner, quota groups, cap pill/banner |
| `renderer/factory/factory-board.ts` | Pure board model: plan selection, stage rule, bands, preview rule, column minimums |
| `renderer/stores/plans.ts` | `trackPlans` / `byDir`: the per-directory plan mirror the board reads |
| `renderer/factory/factory-roles.ts` | Role tags and the chat-only rule |
| `renderer/factory/factory-settings.ts` | Settings and New factory validation (shared field rules), patch and create building |
| `renderer/factory/factory-navigator.ts` | Shell navigation seam, `openFactoryPane` and `openNewFactory` |
| `src/session/factory-event-log.ts` | Event log: the stored ring (`appendEvent`) and the derived, merged view (`factoryEvents`) |
| `renderer/factory/factory-floor-nav.ts` | Pure gamepad model: rows of stops, `nextFloorStop`, `floorFocusId` |
| `renderer/input/pane-pad-handlers.ts` | Generic per-pane pad handler registry the input router asks first |
| `renderer/factory/factory-pane.ts` | Pane id and tab title |
| `renderer/stores/factories.ts` | `useFactories`: mirror of backend status, selected factory, collapse state |
| `renderer/composables/useFactoryPane.ts` | Registers and docks the tab |
| `renderer/components/dock/FactoryPane.vue` | The pane |
| `renderer/components/factory/` | `FactoryMemberRow.vue`, `FactorySettingsForm.vue`, `FactoryBoard.vue`, `FactoryLane.vue`, `FactoryStageCell.vue` (the one place a cell's overflow is decided; uncapped for now), `FactoryCard.vue` |

## Session List tree

The Session List shows every factory as a collapsible 🏭 group in its own
right, not only as a link to this pane. Members leave their folder or runtime
group, so each session appears exactly once.

```mermaid
flowchart LR
    ST[useFactories store] --> SS[sessions-screen<br/>buildSessionGroups + filter]
    SESS[state.sessions] --> SS
    PREFS[group prefs<br/>collapsed: factory:&lt;id&gt;] --> SS
    SS -->|groups| LIST[SessionList.vue]
    SS -->|navList| PAD[gamepad / keyboard walk]
    LIST --> GRP[SessionGroup kind=factory<br/>🏭 name · ▸/▾ · 💬 reminder]
    LIST --> CARD[SessionCard + factoryRow<br/>role tag · twisty · ⚠ enforcement]
```

**Same groups, same walk.** `renderer/factory/factory-list.ts` turns each
factory into an ordinary `SessionGroup` (`kind: 'factory'`, nav id
`factory:<id>`) whose sessions are the live members in tree order, from the same
`flattenFactoryTree` the pane uses. Because a factory is a group, the D-pad, the
wheel, focus and flash all work unchanged. A member with no live session has
no card, but its children still show.

**Members are never hidden.** Collapsing the FM or an SM is how a factory folds
away, so a member is never spawned hidden, the Hide row action is not offered on
one, `setSessionHidden` refuses it, and the list neither filters nor counts a
member that an older build stored as hidden (`isHidden` in
`renderer/hidden-sessions.ts` is the one rule). Otherwise an SM could vanish and
leave its workers sitting under the FM.

**What each tap does.**

| Target | Action |
|---|---|
| ▸/▾ or header | Collapse or expand the factory (persisted per factory in group prefs, default expanded) |
| 🏭 name | `openFactoryPane(id)` |
| FM / SM row (mouse or gamepad A) | That manager's Chat, never its terminal |
| D-pad passing over an FM / SM row | Nothing: no terminal switch, no Chat; focus stays in the list. One rule, `sessionPrimaryView`, drives click, A and auto-select |
| Worker / reviewer / ADHOC row | The normal session switch |
| Manager ▸/▾ on its row | Collapse that subtree (`useFactories().toggleCollapsed`) |
| Amber `💬 who: question (n)` | The asker's Chat. Shown only while the factory is collapsed; `n` is the asker's unread chat count, at least 1 |

**Layout.** Depth indents only the info cell (`--row-depth` × 12px). The
preview column keeps its left edge and width on every row in the wide layout,
and the narrow layout's compact rows are unchanged. Role badges come from
`FactoryRoleTag.vue`, shared with the pane, so ADHOC looks like every other role.
`roleEnforcement` from factory status shows as a ⚠ None chip (Partial only on an old persisted row).

**Filter.** `All | 🏭 Factory | Normal` sits in the list action bar while a
factory exists. Factory shows factory groups only. Normal shows everything else.
Members never appear there because they are claimed out of every other group.
