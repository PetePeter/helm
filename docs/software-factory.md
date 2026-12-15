# Software Factory

**Status: backend only, built in slices (roles, factory instances so far). No UI yet.**

A Factory lets one session (the *boss*) run a small team of other sessions
(*workers*, *reviewers*) on a project without anyone being able to wreck the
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
| `boss` | none | yes | Plans, delegates, reviews, merges. |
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

A factory is one boss with its workers on one project, working toward a target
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

- **Spawn arguments** per CLI provider (sandbox / disallowed tools).
- **Hook policy**: PreToolUse denies, naming the Helm tool to use instead.
- **MCP gates**: who may spawn, merge or close.

The parent link is the existing `createdBySessionId` / `reportsTo`; no second
hierarchy is stored.

## MCP surface so far

`role_list`, `role_get`, `role_set` (local only: hard-denied to Fleet peers and
phones, since a role is the confinement). `factory_create`, `factory_list`,
`factory_get`, `factory_update`, `factory_delete` (the mutators are local only too:
a factory decides what Helm pushes). `session_create` accepts `roleId`; a role
without `canSpawn` cannot call `session_create`, and a `worktree` role must be
spawned by `factory_spawn` (it needs its own worktree), not into the shared checkout.
