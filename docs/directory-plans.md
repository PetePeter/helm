# Directory Plans

Per-directory acyclic directed graph of work items with dependency arrows and a 7-state lifecycle. Plans are folder-level (not session-level like drafts) and persist to individual JSON files under `config/plans/` with dependencies in `config/plan-dependencies.json` (not per-profile).

## Overview

```mermaid
graph LR
    subgraph "Plan Lifecycle"
        P[⚪ Planning<br/>grey #555]
        SG[💡 Suggested<br/>purple #a06cff]
        S[🔵 Ready<br/>blue #4488ff]
        D[🟢 Coding<br/>green #44cc44]
        R[🟣 Review<br/>purple #9b59ff]
        B[🟠 Blocked<br/>orange #ff9f1a]
        DN[✓ Done<br/>grey + strikethrough]
    end

    P -->|"deps completed<br/>(auto)"| S
    SG -->|"Accept"| P
    SG -->|"Reject<br/>(plan archived)"| X[Rejected]
    S -->|"plan_set_state coding<br/>(claim)"| D
    D -->|"plan_set_state review"| R
    D -->|"plan_set_state blocked"| B
    R -->|"plan_complete"| DN
    D -->|"plan_complete"| DN
    DN -.->|"cascades<br/>ready recompute"| P
```

### Status Colors

| Status | Color | Hex | Meaning |
|--------|-------|-----|---------|
| `planning` | Grey | `#555555` | Initial or dependency-blocked planning state |
| `ready` | Blue | `#4488ff` | All dependencies done, ready to pick up |
| `coding` | Green | `#44cc44` | Actively being worked on by a session |
| `review` | Purple | `#9b59ff` | Awaiting review before completion |
| `blocked` | Orange | `#ff9f1a` | Cannot proceed; `stateInfo` should explain why |
| `done` | Grey + strikethrough | `#555555` | Completed (dashed border on node) |
| `suggested` | Purple | `#a06cff` | Awaiting one-tap Accept or confirmed Reject; never startable |

`plan_create` may set `status="suggested"`. `plan_accept_suggestion`
transitions the plan through `planning`; normal dependency recomputation
makes it `ready` when unblocked. `plan_reject_suggestion` archives the plan with
`rejectedAt` and an optional trimmed `rejectionReason`; its lifecycle status
stays `suggested`. Both desktop and Android use the same main-process service.

Older versions could link a suggestion to an idea memory. That link is dropped
when a plan file loads, and an incoming plan file that still carries one is
imported as `suggested`, whatever its status, so it cannot skip triage.

## Architecture

```mermaid
graph TB
    subgraph "Main Process"
        PM[PlanManager<br/>EventEmitter]
        PH[plan-handlers.ts<br/>12 IPC channels]
        SP[persistence.ts<br/>plan file I/O]
        PY[config/plans/*.json]
    end

    subgraph "Renderer Process"
        PS[plan-screen.ts<br/>SVG canvas]
        PE[ItemEditor.vue<br/>Plan edit panel]
        PL[plan-layout.ts<br/>Sugiyama layout]
        PC[plan-chips.ts<br/>Badges + chips]
        SR[SessionList.vue / PlansGrid.vue<br/>🗺️ button + badges]
        DS[draft-strip.ts<br/>Plan chips]
    end

    SR -->|"click 🗺️"| PS
    PS -->|"IPC"| PH
    PH --> PM
    PM -->|"plan:changed"| SP
    SP --> PY
    PS --> PL
    PS --> PE
    PC --> DS
    PC --> SR
```

## Data Model

### PlanItem

```typescript
interface PlanItem {
  id: string;           // UUID v4
  dirPath: string;      // Directory this plan belongs to
  title: string;        // Short title displayed on the node
  description: string;  // Longer description / prompt content
  status: PlanStatus;   // 'suggested' | 'planning' | 'ready' | 'coding' | 'review' | 'blocked' | 'done'
  sessionId?: string;   // Legacy-compatible lead; equals sessionClaims[0].sessionId
  sessionClaims?: Array<{ sessionId: string; claimedAt: number }>; // Ordered by seniority; first is lead
  stateInfo?: string;   // Required context for blocked/question states
  completionNotes?: string;
  size?: PlanSize;      // T-shirt effort: 'S' | 'M' | 'L' | 'XL'
  sequenceId?: string;
  createdAt: number;    // Creation timestamp
  updatedAt: number;    // Last update timestamp
}
```

`sessionId` stays on disk for older phone apps. `sessionClaims` stores every member beside it; order is seniority and is never sorted by claim time. Older files containing only `sessionId` load as one-member plans. A member joining or leaving does not change `updatedAt`. When a plan completes, its claims are cleared, each member keeps `currentPlanId` for factory merge, and non-completing members receive a one-time completion notice at their next hook.

### T-shirt size

`size` is an optional effort estimate, shown as a chip on list rows, in canvas node meta, and on the phone (read-only there).

| Size | Effort |
|------|--------|
| S | < 30 min |
| M | 30 min – 2 h |
| L | 2 – 5 h |
| XL | 5 h+ |

Set it in the desktop plan editor, or via `plan_create` / `plan_update` (`size`; `null` clears). The ranges live once in `PLAN_SIZE_EFFORT` (`src/types/plan.ts`) and feed both the editor labels and the MCP tool descriptions, so AIs sizing a plan see the same scale. It is a label only — nothing schedules or gates on it.

### PlanDependency

```typescript
interface PlanDependency {
  fromId: string;  // The blocker item ID (must be done first)
  toId: string;    // The blocked item ID (can't start until blocker is done)
}
```

### DirectoryPlan

```typescript
interface DirectoryPlan {
  dirPath: string;
  items: PlanItem[];
  dependencies: PlanDependency[];
}
```

## PlanManager (Main Process)

EventEmitter in `src/session/plan-manager.ts`. Stores items in a `Map<string, PlanItem>` and dependencies as a flat `PlanDependency[]` array.

### Operations

| Method | Description |
|--------|-------------|
| `create(dirPath, title, description)` | Create new item. No-dep items become `ready`. |
| `update(id, { title?, description? })` | Update title and/or description. |
| `delete(id)` | Archive an item and rewire its dependency edges. Recomputes ready state. |
| `getItem(id)` | Get a single item by ID. |
| `getForDirectory(dirPath)` | Get all items for a directory. |
| `getStartableForDirectory(dirPath)` | Legacy IPC name for ready items in a directory. |
| `getDoingForSession(sessionId)` | Legacy IPC name for coding/review items claimed by a session. |
| `addDependency(fromId, toId)` | Add edge. Rejects self-loops, cross-dir, duplicates, cycles. |
| `removeDependency(fromId, toId)` | Remove edge. Recomputes ready state. |
| `setState(id, 'coding', sessionId)` | Start ready work; session claims are stored as ordered members with one lead. |
| `completeItem(id)` | `coding`/`review` → `done`. Cascades ready recompute. |
| `exportAll()` / `importAll(data)` | Persistence serialization. |

### DAG Validation

Cycle prevention uses DFS: before adding edge `fromId → toId`, checks whether `toId` can already reach `fromId` through existing edges. Also rejects:
- Self-loops (`fromId === toId`)
- Cross-directory edges (items must share `dirPath`)
- Duplicate edges

### Ready Computation

`recomputeStartable(dirPath)` is the legacy-named ready recomputation pass. It runs after every dependency or completion change:
1. For each item in the directory that is not `suggested`, `coding`, `review`, `blocked`, or `done`:
2. Find all incoming dependency edges (blockers)
3. If all blockers are `done` (or no blockers exist) -> status = `ready`
4. Otherwise -> status = `planning`

### Events

Emits `plan:changed` with `dirPath` on every mutation. PlanManager self-saves to disk on every mutation — no external save listener needed.

## IPC Channels

Core IPC channels registered in `src/electron/ipc/plan-handlers.ts`:

| Channel | Direction | Purpose |
|---------|-----------|---------|
| `plan:list` | invoke | Get all items for a directory |
| `plan:create` | invoke | Create a new plan item |
| `plan:update` | invoke | Update item title/description |
| `plan:delete` | invoke | Archive an item and rewire its dependency edges |
| `plan:addDep` | invoke | Add a dependency edge |
| `plan:removeDep` | invoke | Remove a dependency edge |
| `plan:apply` | invoke | Legacy IPC name that claims a ready item for a session |
| `plan:complete` | invoke | Mark a coding/review item as done |
| `plan:startableForDir` | invoke | Legacy IPC name for ready items in a directory |
| `plan:doingForSession` | invoke | Legacy IPC name for coding/review items owned by a session |
| `plan:deps` | invoke | Get dependencies for a directory |
| `plan:getItem` | invoke | Get a single item by ID |
| `plan:clearCompleted` | invoke | Archive completed plans with no unfinished direct follow-up |
| `plan:cleanup-counts` | invoke | Preview counts for the bulk cleanups below |
| `plan:clear-empty-sequences` | invoke | Archive the project's sequences with no live member plans |
| `plan:clear-unreferenced-contexts` | invoke | Delete the project's contexts with no plan or sequence binding |

All channels exposed via `contextBridge` in `preload.ts` as `window.gamepadCli.plan*` methods.

## Auto-Layout Algorithm

`renderer/plans/plan-layout.ts` implements a Sugiyama-style left-to-right layered layout:

```mermaid
graph LR
    A[1. Topological Sort<br/>Kahn's algorithm] --> B[2. Layer Assignment<br/>Longest path from roots]
    B --> C[3. Within-Layer Ordering<br/>Barycenter heuristic<br/>2-pass]
    C --> D[4. Coordinate Assignment<br/>layer × hSpacing<br/>order × vSpacing]
```

### Layout Pipeline

1. **Topological Sort** — Kahn's algorithm with alphabetical tie-breaking for deterministic output
2. **Layer Assignment** — Longest path from roots (0-indexed). Roots (no incoming edges) go to layer 0.
3. **Within-Layer Ordering** — Barycenter heuristic: forward pass (order by average position of parents) then backward pass (order by average position of children). Minimizes edge crossings.
4. **Coordinate Assignment** — `x = paddingX + layer × horizontalSpacing`, `y = paddingY + order × verticalSpacing`

### Layout Options

| Option | Default | Description |
|--------|---------|-------------|
| `horizontalSpacing` | 280px | Space between layers (left-to-right) |
| `verticalSpacing` | 140px | Space between nodes within a layer |
| `paddingX` | 60px | Horizontal padding from canvas edge |
| `paddingY` | 60px | Vertical padding from canvas edge |
| `nodeWidth` | 200px | Node width for centering |
| `nodeHeight` | 80px | Node height for centering |

### Output

```typescript
interface LayoutResult {
  nodes: LayoutNode[];  // { id, x, y, layer, order }
  width: number;        // Total canvas width
  height: number;       // Total canvas height
}
```

## List View (default)

The canvas stops being readable past a few dozen plans, so the planner opens in a **list** by default. The header's **☰ List / ⌗ Canvas** toggle switches views. The choice is saved per folder. Only the view on show is drawn: the canvas has one card per plan, so it is built when you switch to it and does not slow the list down.

The list shows dependencies when you ask for them instead of drawing every edge:

- **Outline mode:** each sequence is a foldable box (colour, mission, done/total, progress bar), with plans in no sequence in a last "No sequence" box. Inside a box, each plan nests under its first blocker in the same sequence; further in-sequence blockers show as "also after …". Folded branches report `N hidden · M open`, and a fold hiding the selection's chain is marked "◆ selection inside". There are Fold all and Expand all buttons.
- **Status mode:** plans grouped by status (Coding, Review, Blocked, Ready, Planning, Suggested, Done). Done is folded by default.
- **Every row** has a status dot, its P-number and title, a left bar in its sequence's colour, chips for its blockers (orange = still open, blue = done), and `→ N` for the plans it unblocks. In Outline, a blocker chip in another sequence names that sequence. That is how you see a chain leave "that sequence". Status rows show the sequence as a pill instead.
- **Chain highlight** (toggle): selecting a plan marks everything upstream (blue edge) and downstream (orange edge) and fades the rest. Clicking a sequence header selects the whole sequence instead.
- **Graph pane** (toggle): a small left-to-right graph of just the selected chain or sequence, with one dashed lane per sequence. Clicking a node selects it.
- **Linking without drag:** the canvas links by dragging, which a gamepad cannot do. In the list, the side pane manages the selection: a **Sequence** picker moves the selected plan into a sequence or out of all of them, and **Contexts** lists what is bound to the selected plan (or the selected sequence), with Unbind, click to edit, and a **Bind a context…** picker. Each sequence header has ✎ to edit it. All of these use the same IPC as the canvas. The side pane appears whenever something is selected, even with the graph turned off.
- **Input:** ↑/↓ (d-pad or arrow keys) step through rows in render order, ← folds and → unfolds the selected branch, and A or Enter edits. Y, X and B work as on the canvas, and double-click edits, whether or not the plan was selected before (the editor backdrop ignores the second press of a double click).

**Large folders:** a changed plan reloads the folder's plans, but the list redraws only the rows that look different. Everything a row draws is one `PlanRow` object (`plan-list-model.ts`), and an equal row keeps its previous object (`utils/keep-equal.ts`, which compares the whole content). Put anything new a row shows into `PlanRow`, never edit a plan object in place, and pass the row named handlers only.

Filters apply to the list exactly as to the canvas: the list shows the plans in the filtered layout. Mode, folds and both toggles persist per folder in `localStorage` (`plan-list-v1:<dir>`). The sequence selection is session-only. A drag bar between the list and the side pane shares the width between them; the side pane's width persists app-wide (`plan-list:graph-width`, a layout preference rather than a per-folder one) and is clamped to 220 px – 75%. The header's project switcher lists projects A–Z.

Sequences have no stored colour. All of them use the one neutral `PLAN_SEQUENCE_COLOR` (`renderer/state-colors.ts`), so a sequence box or lane never competes with the status colours.

| Module | Role |
|--------|------|
| `renderer/plans/plan-list-model.ts` | Pure: dependency graph, chain walk, status groups, outline rows (sequence boxes + folds), focus-graph layout with sequence lanes |
| `renderer/plans/plan-list-state.ts` | Per-folder view state + persistence, row order for d-pad/arrow navigation |
| `renderer/components/panels/PlanListView.vue` | The list, toolbar and focus graph pane |
| `renderer/components/panels/PlanListRow.vue` | One plan row, shared by Outline and Status |

## SVG Canvas (Plan Screen)

`renderer/plans/plan-screen.ts` renders the plan DAG as an SVG overlay inside `#mainArea`. It is **not** a separate screen — it's a `.plan-screen` overlay checked via `isPlanScreenVisible()` within the sessions case of the screen router.

### Entry / Exit

- **Entry:** 🗺️ Plans button on group headers (column 1, click only)
- **Exit:** B button (gamepad) or ← Back button in plan header
- **Switch project:** the header's project dropdown lists the same directories as the Plans pane; picking one opens its plans in place

### Bulk Cleanup

The header's **Clear unused** button archives stale records in the current project in one click, always behind a confirmation that lists what will go (completed plans and empty sequences; zero counts are omitted):

- **Archive, not delete (P-2600, P-3003):** Clear unused and the plan/sequence Archive actions set an `archivedAt` stamp. Archived records leave every planner list, cleanup counts and the dependency graph (an archived plan's blockers are rewired to its dependents), but stay reachable by id and P-number (`plan_get`, `plan_get_id`) and are read-only. Plan P-numbers are never reused. Archived plans keep their attachments. Each batch is logged with its count and ids. History is the point: what P-number X was is never lost.
- **Order:** completed plans, then empty sequences. A sequence whose only members are archived plans counts as empty.

### Handovers to follow-up plans

Use `plan_complete.documentation` for a short handover. Suggested headings are **What changed**,
**What we learned**, **Dead ends** (what they do and do not rule out), and **Untested**.
Free text still works.

`plan_get` and `session_plan_claim` read the completion notes of direct, finished prerequisites
each time. When notes exist, `handovers` contains the plan UUID (`planId`), `humanId`, `title`,
`completedAt` and `notes` for each source. Treat these AI-written notes as background only.
Empty notes, unfinished plans and indirect ancestors are omitted. With no notes, both
`handovers` and `handoverNotice` are absent.

`notes` ends with what Helm adds from the plan's own memories, when it has any:

```
Facts and dead ends of this plan:
- fact <memory id>: "The reconnect timer stops while the PC sleeps"
Unproven, still only guesses:
- guess <memory id>: "The old connection is never closed"
```

- Facts and dead ends the plan created or was the last to verify, at most 10; guesses it
  created, at most 5. Newest first, then `N more`. One quoted line each, the same as in
  [notes shared on a plan](memory.md#notes-shared-on-a-plan), so a disputed fact says so.
- Left out: ideas, notes without a kind, dormant notes, and notes of no or another project.
- Only for a reader who could find those memories with `memory_search`: a session of the same
  project, of any project while this one shares its memories, or the operator. Everybody else,
  and a caller Helm does not know, gets the completion notes alone. For `session_plan_claim`
  the reader is the caller, not the session it claims for.
- It is worked out on each read and not stored in the plan. The SessionStart hook has its
  own limit for all handovers together, so a long completion note can cut this part there;
  `plan_get` has it in full.
- `plan_complete` returns `openGuesses` (`count` and `hint`) when guesses are left. It never
  blocks. An unreadable memory store gives no count and no added text; the plan still closes.
- What closing does to the notes: [memory.md](memory.md#when-the-plan-closes).

Clear completed keeps a finished plan while any direct follow-up
is unfinished. The preview counts only eligible plans. `plan_clear_completed` reports
`archived` and `kept`. Earlier archives already lost their links, so they cannot supply
handovers.

### Archive view (P-2601)

The planner's third view toggle, **🗄 Archive**, is a read-only list of everything the Clear and Archive actions archived for the current directory's project (scoped like the plan list): plans and sequences, newest archive first, each with its kind, P-number (plans) and archive date (yyyy/mm/dd). Plan Archive confirmations say that the plan remains openable by its P-number; sequence confirmations say it remains available in the Archive. Rejected suggestions have a **Rejected** marker and show their reason when one was provided.

- **Search** by title, or by P-number (`P-2600`, `p2600`, `2600`) — a number matches whole P-numbers only, so `P-26` never finds P-2600.
- **Expand** a row (click, A or Enter) to read its description, mission or context body; the same key or B (Esc) collapses it. There are no edit controls; X and Y do nothing here. B on a collapsed row closes the planner, as elsewhere.
- **Live:** the view refreshes on `plan:changed` (context changes are forwarded on the same channel). Data comes from the `plan:archive-list` IPC channel (`planArchiveList` in the preload bridge), which logs each list's count and any failure; renderer load errors are logged and shown in place.
- The view is not persisted: a folder reopens in List view.

```mermaid
flowchart LR
    A[Clear unused] --> B[plan:cleanup-counts] --> C{anything?}
    C -- no --> N[Nothing to clear notice]
    C -- yes --> D[BulkCleanupModal] -- Clear --> P[clear-completed] --> E[clear-empty-sequences] --> F[clear-unreferenced-contexts] --> G[refresh canvas]
```

### Canvas Features

- **Pan:** Mouse drag on empty canvas area (viewBox-based)
- **Zoom:** Mouse wheel (scale factor 0.9/1.1 per step, focal-point zoom)
- **Nodes:** SVG `<g>` elements with rounded rect (8px radius), status dot, title text, description text, right-edge connector circle
- **Arrows:** Quadratic bezier `<path>` elements with `#arrowhead` marker. Click to remove dependency.
- **Selection:** Click a node to select it (blue highlight border) and open the bottom editor panel
- **Text filter:** Header input matching title or plan number (case-insensitive contains), ANDed with the filter chips. Session-only: Esc, ↺ reset, or leaving the planner clears it — a typed search is transient intent, unlike chip preferences which persist.

### Node Rendering

Each node is a 200×80px SVG group with:
- Rounded rectangle with status-colored stroke (1.5px)
- Status dot (circle, r=5, filled with status color)
- Title text (13px, bold, truncated at 22 chars)
- Description text (11px, grey, truncated at 30 chars)
- Right-edge connector circle (r=6, for dependency arrows)
- Done nodes: dashed stroke (`stroke-dasharray: 6 3`)

### Arrow Rendering

Dependency arrows use quadratic bezier curves:
- Start: right edge of source node (`fromNode.x + NODE_W, fromNode.y + NODE_H/2`)
- End: left edge of target node (`toNode.x, toNode.y + NODE_H/2`)
- Control point: midpoint X, S-curve through midpoint Y
- Stroke: `#555`, 1.5px, with `marker-end="url(#arrowhead)"`

## Editor Panel

`renderer/components/panels/ItemEditor.vue` is the one editor for plans and contexts. The session plan chip under a terminal, the planner list, the canvas and **+ Add** all open it, so a change here reaches every entry point. It is a large centred overlay (about 1100 × 760, capped to the window): fields on the left, and the body, the plan's Description or the context's Content, filling the full height on the right. The body is where the writing happens, so it gets the space. The header holds only the title, save status and ✕; plan Archive and Copy ref sit apart on the left, Cancel, the status actions and Save (last) on the right.

| Field | Behaviour |
|-------|-----------|
| Title, Type, Size, Status, State info, Description | Autosaved (500 ms debounce); Esc or a backdrop click saves and closes. Setting Blocked or Done yourself requires State info. |
| Sequence | Moves the plan into a sequence or out of all of them. Applies immediately (`planSequenceAssign`). |
| Blocked by | Chips for the plans this one waits on (× removes the dependency) and a picker to add one (`planAddDep` / `planRemoveDep`). The picker leaves out the plan itself, current blockers and anything downstream, so it cannot form a cycle. |
| On this plan | Shown when several sessions work on the plan: everyone by name in claim order, the first marked Lead. Read-only; it follows joins, leaves and a change of lead while the editor is open, without touching unsaved text. |
| Completion notes, Attachments | Shown for done plans / saved plans. |
| Context: Type, Permission | Autosaved. |
| Context: Bound to | Chips with × (unbinds on save) and a **Bind to…** picker over the planner's unbound plans and sequences, which binds immediately. |

Workers move and rewrite plans while the editor is open, so it works beside them instead of from the copy it opened with:

- A field you have not touched follows the plan live (`plan:changed`), the header's state included. A field you changed keeps what you typed, and yours is saved over theirs.
- A save sends only the fields you changed (`PlanEdits`, `renderer/plans/plan-save.ts`, shared by the planner, its pop-out window and the chip bar). The state is sent only when you changed it, so fixing a typo never undoes a worker's move to Review or Done.
- A move to Done is never autosaved: a pause while typing the completion notes would finish the plan with half of them. It waits for Save, Done, Esc or B; other changed fields still autosave meanwhile.
- The editor closes on Save or Esc only after everything was saved. If the save fails, or the plan was archived or deleted meanwhile, it says so and stays open with your text. Cancel discards it, as does a second B on the gamepad.

Sequence and Blocked by load the plan's own folder (`usePlanEditorLinks`), because the session chip opens the editor without the planner loaded. They apply at once rather than with the autosave, the same as the canvas; the main process's plan-changed event refreshes every planner view.

## Several Sessions on One Plan

A plan that more than one session has claimed shows its lead plus a count, `<lead> +2`, on its list row, on its chip under the terminal, and on the session row of **every** member, active or not. With one session these places look as they do without sharing. The editor names everyone (see On this plan above).

When two or more of them are a factory's workers in a [huddle](software-factory.md#huddles-several-workers-on-one-plan), the same places say `Huddle, 3 workers`. The tooltip names everyone, the lead first, and who asked for the huddle and why.

Claims hold ids only. `renderer/plans/plan-team.ts` turns them into names from the live session list, so a rename shows at once and a closed or unknown session reads "Unknown session", never a raw id. `PlanTeamBadge.vue` draws the label in all three places. Every update rides on `plan:changed`; the chip bar and the popped-out planner reload on a change in any folder, because a worktree shows plans that belong to its project's folder.

## Plan Badges & Chips

`renderer/plans/plan-chips.ts` provides two display modes:

### Session Card Badges

`createPlanBadge(codingCount, readyCount, blockedCount, reviewCount)` returns an element with:
- Green map badge with coding count (when > 0)
- Blue map badge with ready count (when > 0)
- Orange/purple badges for blocked and review counts (when > 0)
- Returns `null` when all counts are 0

Rendered by the Vue sidebar components from the reactive plan-count maps.

### Draft Strip Chips

`renderPlanChips(sessionId)` appends plan chips to the draft strip (`#draftStrip`):
- Coding/review chips: green/purple legacy class names — click to re-send the plan prompt without changing ownership
- Ready chips: blue legacy class names — click to apply to the active session and transition to `coding`
- Truncated titles (max 20 chars) with map prefix

Called at the end of `refreshDraftStrip()` in `draft-strip.ts`.

## CSS Classes

| Class | Purpose |
|-------|---------|
| `.plan-screen` | Full overlay container inside `#mainArea` |
| `.plan-header` | Top bar with Back button, title, Add Node button |
| `.plan-canvas` | SVG canvas wrapper |
| `.plan-node` | SVG `<g>` for each plan item |
| `.plan-node--selected` | Selected node highlight |
| `.plan-node--done` | Done node styling |
| `.plan-arrow` | SVG `<path>` for dependency arrows |
| `.plan-editor` | Bottom editor panel |
| `.group-plans-btn` | 🗺️ button on group headers |
| `.plan-badge` | Plan badge on session cards |
| `.plan-badge--doing` | Legacy green class for coding badge |
| `.plan-badge--startable` | Legacy blue class for ready badge |
| `.plan-chip` | Plan chip in draft strip |
| `.plan-chip--doing` | Legacy green class for coding chip |
| `.plan-chip--startable` | Legacy blue class for ready chip |

## Persistence

Plans persist to individual JSON files under `config/plans/` (one file per plan item) with a global dependency registry at `config/plan-dependencies.json`. PlanManager self-saves on every mutation. On startup, `PlanManager` loads all files from disk in its constructor. See [plans-file-structure.md](plans-file-structure.md) for the full schema and file layout.

Plans are folder-level data (not per-profile) — switching profiles does not affect plans.

## Tests

| Test file | Count | Coverage |
|-----------|-------|----------|
| `plan-manager.test.ts` | 42 | PlanManager CRUD, DAG validation, cycle prevention, ready-state computation |
| `plan-handlers.test.ts` | 23 | IPC handler wiring, auto-save, channel responses |
| `plan-layout.test.ts` | 17 | Topological sort, layer assignment, barycenter ordering, coordinate assignment |
| `plan-screen.test.ts` | 52 | Canvas rendering, pan/zoom, node selection, add/archive, editor integration |
| `plan-chips.test.ts` | 11 | Badge rendering, chip rendering, click handlers |
| `plan-navigation.test.ts` | 4 | Navigation integration (B button exits, plan screen priority) |
