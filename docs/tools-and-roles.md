# Tools and Roles (Settings)

Settings → **Tools** edits the active Helm profile's tools (CLI types, API tools, ComfyUI);
Settings → **Roles**, its sibling, edits the profile's roles. Both pages carry a
`Profile: <name>` chip because everything on them belongs to the active profile; a profile
switch reloads the window, so the chip is read once.

```mermaid
graph LR
  subgraph Renderer
    TP[ToolsPage] --> TE[ToolEditor]
    TE --> SB[ToolStatusBox]
    TE --> AC[AccountCard]
    RP[RolesPage]
  end
  subgraph Main
    HF[hooks:getLoginFolders / install / uninstall]
    FA[factory:accounts]
    FE[factory:enforcement]
    RS[factory:role-set / role-delete / role-usage]
    QC[quota-cap.ts]
  end
  TP --> HF & FA & FE
  RP --> RS & FE
  FA --> QC
  FS[factory_spawn] --> QC
```

## Why the status box

Four facts decide how a session of a tool behaves, and before this page they lived on four
different pages: whether Helm's hooks are installed in **that tool's** login folder, which
subscription account it bills to, how much of a restricted role it can enforce, and its
prompt-cache timer. The status box shows all four above the tabs, on every tab. Each cell is a
shortcut to the tab or page that owns it. Hooks offers **Install** / **Update** for this tool's
folder directly, because a missing hook silently turns off injections, role policy and
thread-id resume.

Hook state is per login folder (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`), read by main. Tools that
share a folder share the install. The renderer never names a free path: it acts on a folder
that main listed. `tool-status-view.ts` turns the folder state into words and the one action
to offer.

A tab shows a warning count when something in it needs attention: Hooks & safety when the
folder's hooks are missing, outdated, not installable or Python is missing; Basics when a CLI
tool has no provider.

## Account card: derived, read only

The account is not configured. It is derived from provider + profile + login folder
(`quota-scope.ts`), so the same login under two Helm profiles is two accounts. The card shows
the latest 5h / weekly reading with reset times. A stale reading is **kept and badged, never
blanked**: an old number with its age is more useful than nothing. A window that has reset
shows no number. Bars turn amber at 75% and red at 90%.

The factory quota cap is per account. One rule, `session/quota-cap.ts`, answers both
`factory_spawn` (which refuses on it) and `factory:accounts` (which the card shows), so the card
can never disagree with what a spawn does:

- weekly ≥ 85% or 5h ≥ 90% → spawning paused;
- no reading, or a stale one → 1 concurrent worker per account (a stale reading cannot prove
  there is headroom);
- otherwise → allowed.

The thresholds are constants, shown read-only. The "runs out before reset" projection is not
shown on this card.

## Roles page: in place, no admin mode

Roles are a job layered on top of a tool ([software-factory.md](software-factory.md)). The page
autosaves like the rest of Settings. Every write goes through `RoleManager`, which re-validates
it; `role-form.ts` gives the same answer first, so a bad name or an over-long brief shows in
place and is never sent.

- **Ad hoc** is locked: it is the contract that "no role" means "no restriction".
- **Built-ins** (factory manager, sequence manager, worker, reviewer) can be edited, not
  deleted. An edited one is marked customised; **More → Reset to default** (same two-press
  confirm as Delete) brings back the shipped definition.
- **Custom roles** can be added, cloned and deleted. Delete asks twice, in place, and warns when
  saved sessions use the role (`factory:role-usage`), because those sessions will not resume.
- Desktop edits go through `factory:role-set` with no caller session. The MCP `role_set` stays
  refused to factory members.

**Runs on** lists every tool with its enforcement level for the role (`factory:enforcement`).
The level is derived in main from whether the tool's hooks are installed (hooks are a role's only limit), never set by hand. `enforcement-view.ts`
arranges it: the tool's weakest level for the status box, the "N of M tools enforce this role
only partly" note, and the validation state when no tool enforces a role fully. Assigning a
restricted role to a weaker tool is allowed. `factory_spawn` and `session_create` return the
warning as `roleWarning`; it is not posted to any chat, and managers do not relay it.

## Role picker (New session)

The warning belongs where the choice is made. On this PC, the directory picker of a New session
(Quick Spawn → tool → directory) carries a **Role** row: Ad hoc first ("no limits to enforce"),
then every role with its write scope and its level on the chosen tool, read from the same
`factory:roles` + `factory:enforcement` the Roles page uses and arranged by `enforcement-view.ts`
(`rolePickerOptions`, `rolePickerWarning`). The renderer computes no level of its own.

```mermaid
graph LR
  QS[QuickSpawnModal: tool] --> DP[DirPickerModal: role + folder]
  DP -->|Ad hoc| PS[pty:spawn]
  DP -->|role| CR[session:create-with-role]
  MCP[session_create] --> CS
  CR --> CS[HelmControlService.createSession]
  CS --> SC[spawnCli: role limits, level recorded]
  DP -->|Choose another tool| QS
```

- **Full** or Ad hoc: choosing a folder starts the session, as before.
- **None** (or **Partial**, never produced now): a warning box shows the same text `session_create` returns as
  `roleWarning`. Choosing a folder then focuses **Start anyway**;
  **Choose another tool** reopens Quick Spawn on the current tool and keeps the role choice.
- A role `session_create` cannot start is listed but disabled with its reason. Today that is a
  worktree role (Worker): only `factory_spawn` makes its worktree. The rule is
  `sessionCreateRoleBlock` in `role-enforcement.ts`; the service throws its `error`, and the
  picker shows its `hint`, so the two cannot drift.
- A role spawn is `session_create`'s spawn: `session:create-with-role` calls
  `HelmControlService.createSession`, which the MCP dispatcher also calls. The session gets the
  role's brief, spawn limits and recorded level exactly as over MCP. A pending plan context
  travels as its initial prompt.
- Remote-machine spawns have no Role row: the peer spawn takes no role.

Pad: ▲ from the top of a list reaches the Role row, ◀▶ step through the startable roles, ▼ or A
go back to the list. On the warning buttons, ◀▶ switch between them, A activates, B returns to
the list.

## Gamepad and narrow

The pages keep the Settings model: ◀▶ switch pane (list ⇔ detail), ▲▼ move, A activate,
B back, LB / RB step the tool editor's tabs (`useSettingsSubTabs`). Each status-box cell is one
stop. Clone, Move up / down and Delete sit in the header's **More** menu.

Under about 760px of width (`MasterDetail` with `two-screen-when-narrow`), the list and the
detail become two screens with a focusable Back row. The tool editor is a CSS size container:
the status box goes 2 × 2, the tab strip becomes one horizontally scrolling row with the active
tab kept in view, and two-column rows stack.

## Files

| File | Role |
|---|---|
| `renderer/components/settings/tools/ToolsPage.vue` | Tool list, More menu, loads hook / account / enforcement state for the status box |
| `renderer/components/settings/tools/ToolEditor.vue` | The tabbed editor; Hooks & safety cards, Account card on Basics |
| `renderer/components/settings/tools/ToolStatusBox.vue`, `AccountCard.vue` | The box above the tabs, and the account card |
| `renderer/components/settings/tools/RolesPage.vue` | Roles list + detail, Runs-on matrix |
| `renderer/components/settings/tools/{role-form,enforcement-view,account-view,tool-status-view}.ts` | Pure view logic, tested in `tests/tools-roles-view.test.ts` |
| `renderer/components/settings/tools/tools-shared.css` | One look for both pages |
| `src/session/quota-cap.ts` | The per-account cap rule |
| `src/electron/ipc/factory-handlers.ts` | `factory:role-set`, `factory:role-delete`, `factory:role-usage`, `factory:accounts`, `session:create-with-role` |
| `renderer/components/modals/DirPickerModal.vue`, `renderer/composables/useRolePicker.ts` | The New session role row and warning |
| `src/session/role-enforcement.ts` | Level derivation, the warning wording, and `sessionCreateRoleBlock` |
