# Software Factory

**Status: backend only, built in slices (roles, instances, enforcement, spawning, merging, boundary, status so far). No UI yet.**

A Factory lets one session (the *factory manager*) run a small team of other sessions
(*sequence managers*, *workers*, *reviewers*) on a project without anyone being able to wreck the
checkout. The aim is not trust in the models but containment: what a session may
change is decided by Helm, not by its prompt.

## Roles sit on top of CLI types

A session is **CLI type (the engine) + role (the job)**. Roles are not new CLI
types, so every engine works in every job and nothing about spawning an engine
changes. A role is `id`, `name`, `skills[]`, `write` (`none` | `worktree` | `any`),
`canSpawn` and a `brief` injected when the session starts.

| Role | write | canSpawn | Job |
|---|---|---|---|
| `adhoc` (default) | any | yes | Exactly today's behaviour. Fixed: it cannot be edited. |
| `factory-manager` | none | yes | One per factory. Plans, delegates to sequence managers, reviews, merges. |
| `sequence-manager` | none | yes | Runs one stream of work for the factory manager; spawns workers and reviewers. |
| `worker` | worktree | no | One task, inside its own git worktree. |
| `reviewer` | none | no | Reads and reports. |

Roles live in `roles.yaml` in the per-profile config dir (never the repo tree). The
repo ships the same four in `src/config/roles.yaml`, seeded like `cli-types.yaml`;
a missing built-in is restored on load, and `adhoc` is always the built-in one so a
hand-edited file cannot lock every plain session down.

The session carries its role as `factoryRoleId`, a field of its own rather than a new
value of `SessionInfo.role`: that one is a wire contract clients match literally
(`'operator'`). Absent means adhoc. It is in `serializeSession`'s allow-list, so it
survives a restart.

```mermaid
graph LR
    CT[CLI type<br/>engine] --> S[Session]
    R[Role<br/>write scope, canSpawn, brief] --> S
    S -->|createdBySessionId / reportsTo| P[Parent session]
    R -.->|enforced by| E[spawn args · hook policy · MCP gates]
```

## A Factory is an instance

A factory is one factory manager with its team on one project, working toward a target
branch. A project can run **many at once** (say, one per feature line), so a factory
has its own id rather than being a per-project setting: `id`, `projectId`, `name`,
`targetBranch`, `maxWorkers` (default 3, max 16) and `pushToRemote` (default true).
`factories.yaml` in the per-profile config dir holds them; `FactoryManager` follows
the usual feature-manager shape (EventEmitter, injected `persist`).

Membership is stored on the session (`factoryId`, persisted), never duplicated on
the factory: the manager asks the session table how many live sessions a factory has,
so the two cannot drift. That is also the delete rule: a factory with live sessions
cannot be deleted. An adhoc session belongs to no factory.

## Why enforcement is layered

A brief is a request; a model can ignore it, forget it after compaction, or be
talked out of it. So each role limit is applied wherever Helm has a lever:

- **Spawn arguments** per provider (`role-spawn-args.ts`): codex runs
  `--sandbox read-only` for write:none and `--sandbox workspace-write` for a
  worker; claude gets `--disallowedTools Edit,MultiEdit,Write,NotebookEdit` for
  write:none. A restricted role on a tool Helm can neither flag nor hook (a plain
  shell, an API tool) does not start.
- **Hook policy** (`hooks/factory-role-policy.ts`): PreToolUse denies write tools
  whose target is outside the worker's worktree (or any write for write:none) and
  raw `git worktree`, `git branch -d/-D` and `git push` for every factory role.
  Each reason names the Helm tool to use instead (`factory_spawn`,
  `factory_merge`), since the CLI feeds it back to the model.
- **MCP gates**: who may spawn, merge or close.

```mermaid
flowchart LR
    S[Session starts] --> A{role?}
    A -->|adhoc / none| F1[today: nothing added, hooks fail open]
    A -->|factory role| P[spawn args per provider]
    P --> H[hook policy on every tool call]
    H -->|unreadable, unknown role, error| D[deny: fail CLOSED]
    H -->|clear violation| D
    H -->|ok| T[tool runs]
```

The two layers differ on purpose. The ordinary deny rules are user data and fail
open, because a broken rule must never brick a session. A factory role exists to
confine, so its checks fail **closed**: a write whose path cannot be read, a shell
call with no readable command, a role that cannot be found, or an error all deny.
A session that names a role nobody can find is treated as read-only, never as
unrestricted, and one resumed under a deleted role does not start.

The role has to follow the session everywhere a CLI is spawned, or restarting or
restoring it from the recycle bin would quietly promote it to adhoc. So the
resolver hangs off the `SessionManager` (like the spawn cwd context) rather than
being passed by each caller, a resume re-reads the role from the session row, and
recycle-bin entries carry `factoryRoleId` / `factoryId`.

The parent link is the existing `createdBySessionId` / `reportsTo`; no second
hierarchy is stored.

## One branch model at every level

Every factory session except the factory manager works on its **own branch in a
Helm-managed worktree, cut from its parent's branch**. The factory manager's
branch is the factory's `targetBranch`, in the main checkout. Finished work moves
up one level at a time, so the same logic holds however deep the tree is.

```mermaid
graph TD
    T["targetBranch (main checkout)<br/>factory manager"] --> S["S-checkout-flow<br/>sequence manager"]
    S --> W1["P-0004-add-cart<br/>worker"]
    S --> W2["P-0005-pay-button<br/>worker"]
    S -.->|reads project dir, no branch| R[reviewer]
    W1 -->|factory_merge by the SM| S
    S -->|factory_merge by the FM, then push| T
```

A sequence manager is `write: none` yet still has a worktree: it exists so Helm can
merge its workers into it. A reviewer neither writes nor spawns, so it has nothing to
merge and reads from the project directory (it can `git diff` any branch).

## Spawning, worktrees and caps

`factory_spawn {factoryId?, roleId, cliTypeId, planId? | sequence?}` makes the caller
the new session's superior (`createdBySessionId`, plus `reportsTo` so the child
reports to it). It is refused when the caller's role has `canSpawn: false`, and a
child joins the caller's factory (naming a different one is refused). The factory
manager itself is the root: it is made with `session_create` (`roleId` + `factoryId`).

```mermaid
sequenceDiagram
    participant P as Parent session
    participant H as Helm
    participant G as git
    P->>H: factory_spawn(worker, plan P-0004)
    H->>H: caps: maxWorkers, weekly quota under 85%
    H->>G: worktree add -b P-0004-slug (from the parent's branch)
    H->>H: worktree becomes a project directory
    H->>H: spawn in the worktree, claim the plan
    H-->>P: sessionId, worktree path, branch
```

- **Names**: `P-<plan number>-<slug>` for work on a plan, `S-<slug>` for a sequence
  (just a branch slug for now; sequence binding comes later). Two factories on one
  project cannot clash: if the branch, the path or a registered worktree already
  exists, the spawn is refused and nothing is touched.
- **Where**: beside the repository (`<repo>.helm-worktrees/`), so the working tree is
  never written to. While it lives the worktree is registered as an extra directory
  of its project, which is what lets the working-directory gate, project grouping and
  plan claim treat it like any project folder; it is removed again at merge.
- **Caps**: `maxWorkers` is per factory and counts live `write:worktree` sessions.
  The quota cap is per account and CLI type (sessions of one CLI type share an
  account): any fresh reading at or above 85% weekly refuses the spawn. No reading
  means no refusal.
- **Rollback**: if the process cannot start or the plan cannot be claimed, the
  session, worktree, branch and project directory are removed again.

## Merging and the close gate

`factory_merge {sessionId}` is callable only by the session that spawned the target
(its `createdBySessionId`). It merges the child's branch into the **caller's** branch,
in the caller's own checkout (the main checkout for the factory manager), then closes
the child, removes its worktree and branch, and completes a worker's plan. Each step
is reported. Preconditions fail loudly before anything changes: the child has
uncommitted changes, the child still has live sessions branched from it, or the
parent's checkout is on another branch or has tracked changes (Helm never switches the
user's branch or merges over their work).

- **The main checkout**: a manager lands on the target branch in the user's own checkout,
  so Helm needs it **on `targetBranch`, with no uncommitted changes to tracked files**. Helm
  never switches branches or stashes for the user. When it is not ready, `factory_merge`
  changes nothing and its error tells the manager to `factory_ask` the user, naming exactly
  what to do (switch back to the branch, or commit/stash); the manager retries afterwards.
  Merges below the manager happen in a Helm-made worktree and have no such constraint.
- **Conflict**: the merge is aborted, the conflicting files are returned, and the
  child, its worktree and its branch stay exactly as they were. The parent's checkout
  is left clean.
- **Push**: only a merge that lands on the factory's `targetBranch` is ever pushed,
  and only when the factory has `pushToRemote` on. A push failure is reported and
  does not undo the merge or the cleanup. Factory roles cannot push themselves; the
  hook policy denies raw `git push`, so Helm is the only pusher.
- **Order**: the session is closed before its worktree is removed (a live process
  holds its working directory on Windows), with retries while the lock clears.
- **Close gate**: a session whose own worktree still exists, clean or dirty, cannot be
  closed, and the refusal names `factory_merge`. It lives in one place,
  `SessionManager.setCloseGuard`, which every user-driven close ends in: the desktop UI
  (`session:close`, `session:remove`, a terminal `pty:kill`), the phone and MCP
  (`session_close`). Only a process that already exited (`force`) and Helm's own cleanup
  (`skipCloseGuard`: merge, rollback, switch CLI) pass. It is scoped to factory sessions with
  a branch of their own; adhoc sessions, a factory manager and reviewers close as before.

## The messaging boundary and ad hoc members

A factory is **sealed both ways**, by one function (`canDeliver`, in
`factory-messaging.ts`) that every inter-session send asks: `session_send_text`,
`session_send_input`, `session_clear` / `compact` / `quick_compact`, another
session's draft, and a Mess poke to a named session.

| Sender | Target | Result |
|---|---|---|
| the user (desktop, phone, chat, scheduler) | anyone | allowed: the user is not a session |
| outside any factory (or another factory, or a Fleet peer) | a factory member | refused: *attach a session to factory X to talk to its factory manager* |
| a factory member | a session outside its factory | refused |
| role session | role session, same factory | allowed |
| attached ad hoc member | factory manager / sequence manager | allowed |
| attached ad hoc member | worker / reviewer | refused |

An **attached ad hoc member** is a normal session with `factoryId` set (`factory_attach`,
or the same service method from the UI): role `adhoc`, full write access, no worktree,
no close gate, no role enforcement. It exists so the user can reach the managers from
a normal session. It cannot spawn factory roles, and nothing can self-attach: only the
user or a manager of that factory attaches one.

## Status, and reaching the user

`factory_status` (MCP) and `factory:status` (IPC) return one shape, `FactoryStatus` in
`src/types/factory.ts`: per factory its settings, `workerCount`, `readyCount`
(startable plans of the project), `intakeCount` (always 0 until intake exists), the
`pending` question, and `members` nested by who spawned whom (roots: the factory
manager and attached ad hoc sessions). Live state (dot, mission, ETA, preview) is not
repeated: the UI joins on `sessionId` with the session store. `factory:changed` pushes
the same shape, debounced, when a factory or a member's session changes. The IPC
domain is `factory` (`factoryStatus`, `factoryRoles`, `factoryCreate`,
`factoryUpdate`, `factoryDelete`, `factoryAttach`, `onFactoryChanged`).

Managers talk to the human **only through Helm's chat**, never the terminal.
`factory_ask {question, why, options?}` (factory manager or sequence manager) records
one pending question on the factory, sets the caller `surfaced` (its own row in the
session list) and posts the question into the caller's chat through the existing
`sendChat` fan-out, which is what shows it in the chat view and notifies the phone.
`factory_settle` clears the pending question and `surfaced`; the chat history stays.
The user answering does **not** settle: the manager decides when to fold back. One open
question per factory, so a second manager waits for the first to settle.

A replacement session (quick compact, switch CLI) takes the old one's place in the
tree: same parent, branch and `surfaced`, and its children are re-parented to it, or
`factory_merge` would stop answering to the right session.

Factory sessions are ordinary Helm sessions: compaction, `/clear`, `/export`, skills,
memory, todos, ETA, mission, keep-warm, schedules and hook injections all apply. The
role policy blocks file writes, raw `git worktree` / `branch -d,-D` / `push` and
disallowed spawns, and nothing else; a test pins that Helm MCP tools pass for every
role, including a role that cannot be resolved.

## A session knows its role

The role reaches the session through the existing hook injection path
(`ContextInjector`), not the spawn prompt, so it is repeated whenever the context is
reset:

- **SessionStart** (which fires again after a compaction or `/clear`): the role's
  `brief`, then a generated block: role, factory, parent session, own branch and
  worktree, plan (worker) or sequence (sequence manager), the factory's target branch,
  who it may message, and how to finish (a worker commits then tells its parent it is
  done; managers use `factory_merge`, `factory_ask`, `factory_settle`).
- **UserPromptSubmit**: one line, like the mission reminder:
  `[HELM_ROLE] worker · P-1870 · parent SM tabs · branch P-1870-tab-focus`.
- **Skills**: a role's `skills[]` are listed to activate with `skill_activate`, on top of
  the skills Helm offers every session anyway.

Ad hoc sessions, including ones attached to a factory, get none of this. The default
briefs are short and imperative and live in the shipped `roles.yaml`; the spawn prompt
carries only the task. Because the role comes through hooks, a factory role is meant for
a CLI whose hooks are installed.

## Chain of command, hooks and sandboxes

- The org is **FM -> SM -> worker/reviewer**. The factory manager may start only sequence
  managers; only a sequence manager starts workers and reviewers (and not another SM).
- **Hooks are required.** `factory_spawn` (and `session_create` with a role) refuses a factory
  role on a CLI type whose hooks are not installed, because the path and git rules run as
  hooks. If the check is not wired at all, it refuses too.
- **Codex workers** run `--sandbox workspace-write`, but a worktree's `.git` is a file pointing
  at `<main>/.git/worktrees/<name>`, outside the sandbox. Checked with the real CLI: a commit
  from a worktree under `codex sandbox` fails with `index.lock: Permission denied`. So the
  worker is started with `--add-dir` for that admin dir plus the shared `objects`, `refs` and
  `logs` (`worktreeWritableGitDirs`), and deliberately **not** `hooks` or `config`. With those
  flags a real `codex exec` commit from a worktree succeeded. Trade-off: a worker can move refs
  in the shared repo, which the git deny rules do not prevent for codex. One caveat from the
  same run: on this Windows machine `codex exec --sandbox workspace-write` did not stop a write
  outside the workspace at all, so that the `--add-dir` set is *sufficient* under an enforcing
  sandbox is verified for `codex sandbox` denial only, not the allow case.

## Known limits

- A shell redirect (`echo x > file`) is not parsed by the hook policy; codex roles are
  sandboxed by their spawn args, claude write:none by its disallowed tools.
- The hook policy reads shell commands token by token (it sees through `$(...)`, backticks,
  subshells and `git -c alias.…`, and denies `update-ref` and branch renames), but it is not a
  shell parser: an encoded or script-generated command can still get around it.

## MCP surface so far

`role_list`, `role_get`, `role_set` (local only: hard-denied to Fleet peers and
phones, since a role is the confinement). `factory_create`, `factory_list`,
`factory_get`, `factory_update`, `factory_delete` (the mutators are local only too:
a factory decides what Helm pushes). `session_create` accepts `roleId`; a role
without `canSpawn` cannot call `session_create`, and a `worktree` role must be
spawned by `factory_spawn` (it needs its own worktree), not into the shared checkout.
