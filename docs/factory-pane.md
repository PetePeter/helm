# Factory pane

A factory is a group of ordinary Helm sessions working one project towards one
target branch: a factory manager (FM), the sequence managers (SMs) under it, and
their workers and reviewers, plus any ad-hoc session the user attached. The
session list shows a factory as one 🏭 row; this pane is where its members are
read and reached.

The pane is a **view of backend state, not a second owner of it**. It reads one
status object, joins it to the session store the rest of the app already uses,
and renders a tree. Nothing about a member is stored or decided here.

```mermaid
flowchart LR
    BE[Factory backend] -->|status / onChanged| SRC[factory-source<br/>one adapter, degrades to empty]
    SRC --> ST[useFactories store<br/>selected factory, collapse state]
    ST --> TREE[factory-tree<br/>flatten + join + banner + quota]
    SS[Session store<br/>activity, mission, ETA, quota] --> TREE
    TREE --> PANE[FactoryPane.vue]
    PANE -->|⌨ / 💬 / row click| NAV[factory-navigator]
    PANE -->|⋮ / right-click| MENU[shared session menu]
    NAV --> SHELL[MainWindowApp<br/>activate session + dock pane]
    ST -->|first factory appears| REG[useFactoryPane<br/>register + dock the tab]
    SESS[Session list row] -->|openFactoryPane id| NAV
    PANE -->|⚙ Settings: update id patch| SRC
```

## Why it is built this way

**One adapter, optional everywhere.** `renderer/factory/factory-source.ts` is the
only code that knows the bridge exists. Until the backend merges, it reads a
provisional `window.helm.factory` (`status()`, `onChanged(cb)`, `update(id,
patch)`). The target API is `factoryClient.factoryStatus` /
`factoryClient.factoryUpdate` plus `eventsClient.onFactoryChanged`; switching to
them at integration is a change to this one file (and the worker cap, below). The pane was built ahead of the backend,
and a main process without it must give an empty, working UI. So a missing
method degrades to "no factories" and "cannot edit" rather than throwing, and
whatever does arrive is normalised: a malformed factory or member is dropped, not
rendered half-broken. `onChanged` may push the new status or only nudge; a nudge
is answered by re-reading `status()`.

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

**The tab exists only while a factory does.** `useFactoryPane` registers the
dynamic pane `factory:main` (titled `🏭 <name>`) when the backend reports a
factory and unregisters it when none remain. Unregistering hides the tab without
touching its saved slot, so it returns where the user left it. The id is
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
| Header | Name (a switcher when several factories exist), target branch, `workers/max`, push on/off, intake count (only while non-zero), "n ready to start" (`readyCount`: plans that can be started now, not plans awaiting merge), quota meters, ⚙ Settings |
| Quota meters | Freshest 5h and weekly reading per CLI type among the factory's members; stale readings ignored like the session ring; amber/red thresholds shared with the ring |
| Tree | factory → FM → SMs → workers/reviewers, ad-hoc members beside; 12px indent per level |
| Collapse | FM and SM rows with children only; keyed by session id so it survives status pushes; a collapsed row shows how many members it hides |
| Row | Activity dot, role tag (FM/SM/W/R/ADHOC), plan id, name, branch, mission line, ETA, ⌨ 💬 ⋮ |
| Session gone | A member whose session is not in the store is dimmed, grey and "not running"; it has no actions because there is nothing to act on |
| Settings | Name, target branch, max workers (1 to 16, mirroring the backend's `MAX_FACTORY_WORKERS`; import it at integration), push. Only changed fields are sent, after local checks; the backend's refusal is shown without Electron's "Error invoking remote method" wrapper |
| Gamepad / keyboard | The row is the one D-pad stop; Enter and Space on it open it. Its twisty and ⌨ 💬 ⋮ buttons join the focus order only while focus is inside the row, so a long tree is one stop per row. The pane takes initial focus on an openable pending banner, else the first row |

## Opening a factory from elsewhere

```ts
import { openFactoryPane } from './factory/factory-navigator';
await openFactoryPane(factoryId); // selects it, then shows (or restores) the tab
```

The session list's 🏭 row calls this. It is safe before the shell has installed
its navigator: the selection is recorded and the pane shows it once it opens.

## Files

| File | Role |
|------|------|
| `src/types/factory.ts` | The status contract shared with the backend |
| `renderer/factory/factory-source.ts` | The one bridge adapter; normalisation and graceful degradation |
| `renderer/factory/factory-tree.ts` | Pure view-model: flatten + collapse, session join, banner, quota groups |
| `renderer/factory/factory-roles.ts` | Role tags and the chat-only rule |
| `renderer/factory/factory-settings.ts` | Settings form validation and patch building |
| `renderer/factory/factory-navigator.ts` | Shell navigation seam and `openFactoryPane` |
| `renderer/factory/factory-pane.ts` | Pane id and tab title |
| `renderer/stores/factories.ts` | `useFactories`: mirror of backend status, selected factory, collapse state |
| `renderer/composables/useFactoryPane.ts` | Registers and docks the tab |
| `renderer/components/dock/FactoryPane.vue` | The pane |
| `renderer/components/factory/` | `FactoryMemberRow.vue`, `FactorySettingsForm.vue` |
