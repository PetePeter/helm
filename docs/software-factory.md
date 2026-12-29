# Software Factory

**Status: built in slices (roles, instances, enforcement, spawning, merging, boundary, status so far). Settings UI: [tools-and-roles.md](tools-and-roles.md).**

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
| `factory-manager` | any | yes | One per factory. Plans, delegates to sequence managers, reviews, merges. Full access (the user's call): any command, files in any folder, and none of the role deny-list (phones, restart, projects, skills, peers...); still no `session_create` except a shell, and the seal still binds it. |
| `sequence-manager` | none | yes | Runs one stream of work for the factory manager; spawns workers and reviewers. |
| `worker` | worktree | no | One task, inside its own git worktree. |
| `reviewer` | none | no | Runs the tests on a checkout of one worker's branch, reads and reports. |
| `investigator` | none | no | Extra brains for a stuck worker: works in that worker's worktree, answers it, and closes ([below](#investigators)). |

The built-in roles come from code only (`BUILTIN_ROLES` in `role-manager.ts`); nothing is
seeded. `roles.yaml` in the per-profile config dir (never the repo tree) stores only what the
user owns: custom roles, and built-ins they edited, marked `customised: true`. On load an
unmarked built-in entry (a copy seeded by an older release) is ignored, so a release's new
brief always reaches existing installs; editing a built-in back to the shipped definition, or
Reset to default, drops it from the file. A missing built-in is restored on load, and `adhoc` is always the built-in one so a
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
`targetBranch`, `maxWorkers` (default 3, max 16) and `pushToRemote` (default true for
`factory_create`; the New factory form starts it on only when the checkout has a remote).
`factories.yaml` in the per-profile config dir holds them; `FactoryManager` follows
the usual feature-manager shape (EventEmitter, injected `persist`).

**Repository.** A project can hold several folders, each possibly a repo with more repos one
level down. A factory works in one, `repoPath`, picked at creation (New factory form's Repo
dropdown, shown when the project has more than one, or `factory_create` `repoPath`) and fixed
after: its worktrees and branches live there. Absent = the project's folder. Candidates and
the check are `session/factory-repos.ts`; a repo in a subfolder is added as a project folder so
members spawned there resolve to the project. Every git op (spawn, merge, push, cleanup, close
check, status branches, folder trust) goes through `factoryRepoDir`; plans stay on the project.

**Keep-warm toggles.** `keepWarmManagers` (factory manager + sequence managers) and
`keepWarmWorkers` (everyone else, reviewers included), both default off, set on the
desktop factory settings or via `factory_create` / `factory_update`. They drive the
ordinary per-session `keepWarm` switch: a new member is warmed at spawn when its group's
toggle is on, and a toggle that actually flips updates that group's live members
(`session/factory-keep-warm.ts`, each change logged with who and why). Any other factory
edit leaves `keepWarm` alone, so a per-session choice made afterwards survives. Attached
ad hoc sessions follow neither toggle. A warm manager goes **asleep** after 3 idle
pings (quick compact with a handover, no more pings, not frozen) and wakes on any real
input or work — see [Factory managers sleep](session-freeze.md#factory-managers-sleep). A
manager's ping also carries `KEEP_WARM_MANAGER_TEXT` (`keep-warm-prompt.ts`): check the team with
`factory_status`, land finished work, start the next startable plan, unblock members. A manager's
idle time is its team's stall.

Membership is stored on the session (`factoryId`, persisted), never duplicated on
the factory: the manager asks the session table how many live sessions a factory has,
so the two cannot drift. That is also the delete rule: a factory with live sessions
cannot be deleted. An adhoc session belongs to no factory.

A member's name never repeats its role: the row's role badge already shows it. A factory
manager started without a name (the New factory form, `session_create` with
`roleId: factory-manager`) is named after its factory; `factory_spawn` defaults to the plan
(P-number and title) or the sequence. A leading role word in a given name ("FM …",
"Sequence manager …") is stripped.

## Why enforcement is layered

A brief is a request; a model can ignore it, forget it after compaction, or be
talked out of it. So each role limit is applied wherever Helm has a lever:

- **Spawn arguments** (`role-spawn-args.ts`) do not confine: hooks are a role's only limit
  (the user's call: codex's sandbox blocked ssh and the network). A codex role runs unattended with
  `-c sandbox_mode="danger-full-access" -c approval_policy="never"
  -c mcp_servers.helm.default_tools_approval_mode="approve"` (`CODEX_ROLE_ARGS`): config overrides,
  not flags, so they never clash with a flag already in the CLI type's command; Helm's own tools are
  pre-approved because "never" refuses MCP calls that need approval. Other providers get nothing.
  Extra arguments are split quote-aware, so a path with a space stays one argument.
- **Hook policy** (`hooks/factory-role-policy.ts`), PreToolUse, fail closed:
  - *Writes.* A write tool is denied outside the worker's worktree (by REAL path, so a link inside
    it does not lead out; every path key of the call is checked, not the first) and for anything
    under git's own metadata, however Windows spells it (`.git.`, `.git `, `GIT~1`,
    `.git::$DATA`, read from the real path); any write at all is denied for write:none. A path
    that starts with `~` or uses `$VAR` / `%VAR%` is refused: whether the CLI expands it is not
    knowable here. A call that names no tool is denied for a restricted role.
  - *Git is an allow-list* (not a deny-list). Read-only subcommands (status, log, diff, show,
    blame, grep, ls-files, rev-parse, `branch` with no args or `--list/-a/-v`, ...) for every role;
    plus add, commit, restore, stash, rm, mv, `checkout -- <paths>`, merge, rebase, cherry-pick,
    revert, reset for a worktree role, from a shell that starts in its worktree and without a
    `cd`. Refused regardless of scope: config, remote, send-pack, update-ref, worktree, push,
    clean, fetch/pull, `branch -m/-d/-f/-c/--force`, `checkout -b/-B`, any option before the
    subcommand (`-c`, `-C`, `--config-env`, `--git-dir`, `--work-tree`), any `GIT_*` environment
    assignment, flags that write elsewhere or run a program (`--output`, `-O`, `--exec`), and any
    subcommand not on the list, so an alias is refused too.
  - *Foreign MCP tools.* Another MCP server's tool is denied by default; the role lists what it may
    call in `mcpAllow` (`roles.yaml` / `role_set`: exact names or `prefix*`, never Helm's own
    tools). A listed tool of a worker that carries a path is still held to the worktree.
  - *Granted folders.* `extraWriteRoots` (`role_set`, absolute paths) lets a write:worktree role
    also write inside those folders (desktop staging, an evidence archive); `[]` clears it.
    Helm's own `mcp__helm__*` tools are never touched by this policy (they have their own gates).
  - *Nested agents.* A shell command that starts another AI CLI (claude, codex, copilot, gemini,
    opencode, aider, ... also through env, sudo, npx, `pnpm dlx`, `gh copilot`) is refused: a
    nested agent runs outside every limit.
  - *The shell is read fail-closed* (`hooks/shell-words.ts` lexer, `hooks/shell-strict.ts` rules).
    For any role that is not write:any, a shell call is allowed **only if it resolves completely
    into plain commands**; otherwise it is refused with a reason. Refused: a program name or git
    subcommand made of something unresolved (`$(which git) push`, `git $(echo push)`, `$G push`,
    PowerShell backtick escapes, cmd carets, script blocks, and a call operator or dot-source
    followed by a computed name, at the start of a command or inside a script block (`& ('gi'+'t') push`,
    `1 | ForEach-Object { & $git push }`, `. (...)`), and a program a wrapper runs that is not plain text
    (`env $G push`, `time $(which git) push`, and the words of a wrapper prefix with their option
    values: `env -u X $G push`, `nice -n 5 $G push`); an interpreter on
    inline text, wherever its flag sits among the options and however it is glued or clustered
    (`sh -c`, `bash -o pipefail -c`, `bash -lc`, `pwsh -ExecutionPolicy Bypass -Command` / `-wd . -c`
    / `-enc`, `cmd /c` and `cmd /cgit push`, `python -W error -c` / `-c"x"`, `node -r x.js -e` /
    `-e1` / `-pe` / `--eval=`, `perl -I lib -e`, `ruby`/`lua`/`php -d a=b -r`, `deno eval`) or fed
    by a pipe, heredoc or here-string (`echo ... | sh`, `sh <<EOF`); `eval`, `iex`,
    `Invoke-Expression`, defining an alias or function (`Set-Alias`, `sal`, `alias`, `function`),
    and setting an environment variable by cmdlet with no `NAME=` to match (`Set-Item Env:GIT_DIR`,
    `New-Item Env:...`, `sv GIT_DIR`, `setx`, a bare `GIT_*` name given to a setter), moving or
    copying onto an Env:/Alias:/Function:/Variable: path, and a directory change (`cd`, `sl`,
    `pushd`, `Push-Location`) onto one of those drives, where every later bare name is a write.
    The same place is spelled three ways (`Env:`, `Environment::`, `Microsoft.PowerShell.Core\Environment::`),
    so the class is closed rather than the spelling: a path command or directory changer with any
    provider-qualified argument (`::`) other than `FileSystem::` is refused (`Registry::`,
    `Certificate::`, `WSMan::`, ...), with no list of providers; and a path or name that is
    COMPUTED is refused whatever it evaluates to (`Set-Item (Join-Path Env: X) 1`, `cd ('En'+'v:')`,
    `Set-Item "$('Env:')X" 1`): the lexer marks a command whose argument holds `(`, `$(` or `${`, and
    the path/name cmdlets and directory changers refuse it (a plain `git commit -m "$(cat msg)"` is
    not one of them), as they refuse a VARIABLE in the path or name position (`Set-Item $_ 1` fed by
    `'Env:X' | ForEach-Object { ... }`). A script block does not hide what is inside it: the lexer gives
    every script-block brace a word of its own, glued or not (`{git push}` is `{`, `git`, `push`, `}`;
    `${var}`, `@{...}`, `{a,b}`, `x.{js,ts}` and `--opt={x}` stay inside their word), a command's
    words are cut at those braces and each piece is checked as a command of its own, git rules included
    (`1 | ForEach-Object { Start-Process claude }`, `Measure-Command { gh pr create }`), except that
    a piece starting with `$_` / `$PSItem` is the pipeline item (`ForEach-Object { $_.Name }`).
    **Known over-blocks** of the computed-argument rule, accepted because the reader cannot tell the
    harmless from the hostile: `cd "$(git rev-parse --show-toplevel)"` (run `git rev-parse
    --show-toplevel`, then `cd` to the printed path), `Set-Content x (Get-Date)`, `Copy-Item a
    (Join-Path ...)`, `cp $(ls) out`, `Set-Variable x (Get-Date)`, a `cd`, `cp` or `mv` whose path is a
    variable (except `mv`/`cp` under the Bash tool: POSIX has no Env: drive); the **known** launchers `Invoke-Command`,
    `Start-Process`, `start`, `Invoke-Item`/`ii`, `New-PSDrive` (an Environment drive), `Invoke-CimMethod`, `wmic`, `conhost`, `wt`,
    `forfiles`, `env -S`, `env -C`/`--chdir`, `timeout`, `wsl`, `xargs`, `find -exec`,
    `runas`, scheduled-task makers (a list, not "any launcher": a program that launches
    programs and is not on it is a residual); remote actions an agent never takes (`gh` entirely,
    `npm`/`yarn`/`pnpm publish`). `ssh`, `scp` and `sftp` are allowed: factories prove installers on
    test VMs (the user's call); any other AI CLI, looking through every launcher
    prefix and through `yarn <bin>` / `pnpm <bin>` (a nested agent runs unconfined);
    and ANY tool whose input carries a command string (Claude's Monitor, codex `shell_command`, a
    tool nobody has written yet) is treated as a shell. A substitution inside an ARGUMENT of an
    allowed command is fine when its inner commands pass (`git commit -m "$(cat <<'EOF' ...)"`).
    State-changing git must run with no directory change anywhere in the call (`cd`, `pushd`,
    `Push-Location`, `Set-Location`, `popd`, `chdir`, `sl`) and from a shell that starts in the
    worktree. Script files (`bash build.sh`, `node tool.js`, `python -m pytest`, `npm test`) are
    allowed: what a script does is a documented residual.
  - *Git detail.* Short options are read as clusters with their glued values (`rebase -fx"cmd"`,
    `grep -nO'cmd'` are refused); `checkout` restores paths only, with exact allow-listed flags and
    at least one path after `--` (`git checkout other --` still switches branch); `branch` creates
    a branch whenever a name is given without `--list`, whatever listing flags come with it. Any
    abbreviation of three or more characters of `--open-files-in-pager`, `--exec`,
    `--output`, `--unsafe-paths`, `--upload-pack`, `--receive-pack` is refused (git accepts them),
    as are attached `-O...` and `rebase -x...`. `checkout` restores files only (`-- <paths>`);
    `rebase` takes no branch argument that would switch. Tags are list-only; `stash drop`, `clear`,
    `branch`, `create`, `store` are refused. Helm's own merge, worktree add and push name branches
    by their full `refs/heads/...`, so a tag named like a branch changes nothing.
  - The shell and git checks remain **best-effort**: they read the command line, not what a script,
    a Makefile, a package script or a program that runs git does with it.
  Each reason names the Helm tool to use instead (`factory_spawn`, `factory_merge`), since the CLI
  feeds it back to the model. If the session itself cannot be looked up, the hook receiver also
  fails closed, unless that session was already seen as ad hoc.
- **Helm's own git** (`factory-git.ts`) runs every call with `core.fsmonitor=false`,
  `core.hooksPath` at the null device (checked with git 2.51 for Windows: `NUL` and `/dev/null`
  both disable hooks) and `protocol.ext.allow=never`, so nothing planted in the shared repository
  runs inside Helm. The factory records its target branch's push URL before the first member
  exists (`Factory.pushUrl`); a push goes to that URL itself and is skipped, with the reason, when
  the remote now points elsewhere. Changing `targetBranch` or `pushToRemote` re-learns it.
- **MCP gates**: who may spawn, merge or close, who may message whom, and how sessions are
  created (below).
- **Reported, not gated**: on a CLI without installed hooks the role still starts and carries
  an enforcement level the UI warns on ("Chain of command and hooks").

```mermaid
flowchart LR
    S[Session starts] --> A{role?}
    A -->|adhoc / none| F1[today: nothing added, hooks fail open]
    A -->|factory role| P[spawn args: codex runs unattended]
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

A factory session is **not restorable from the recycle bin** (P-2586): its place in the tree and
its worktree are gone by then. The one shared restorer (desktop, MCP `recycle_bin_restore`,
phone) refuses an entry with a `factoryId`; the bin still lists it, and `factory_cleanup` still
reads it.

The parent link is the existing `createdBySessionId` / `reportsTo`; no second
hierarchy is stored.

## The trunk model

The **trunk** is the factory's `targetBranch`, in the main checkout. Managers work from it and have
no branch of their own. Every worker gets its **own branch in a Helm-managed worktree, cut from the
trunk**, and its work goes back as **one commit**, landed by the session that spawned it.

```mermaid
graph LR
    T["trunk: targetBranch<br/>(main checkout, FM and SMs)"] -->|factory_spawn| W["P-0004-add-cart<br/>worker's worktree"]
    W -->|reviewer works here| W
    T -->|factory_sync: trunk into the branch,<br/>conflicts resolved here| W
    W -->|factory_merge by the SM:<br/>one commit, then push| T
```

The order is: finish, review, sync, re-test, land. Why this shape (the user's choice, P-2637): with
a branch per sequence, work reached the target only when a whole sequence landed and branches fell
over a hundred commits behind. Now each plan lands as it is done, and because a branch must contain
the trunk before it lands, **a conflict is always met in the worker's branch, never on the trunk**.

- **Which sequence a manager runs** is recorded on its session (`factorySequenceId`), set by
  `factory_spawn`, whose `sequence` is the id or exact title of a sequence of the factory's project
  (an unknown or ambiguous one is refused, and so is one that already has a live manager).
- **Sequences from before this model**: a sequence manager that has a recorded `S-<slug>` branch
  keeps it, with its worktree, until its sequence lands. Its workers are cut from and merged into that
  branch, and the factory manager merges it into the trunk, with merge commits as before. Nothing
  is migrated and no new `S-` branch is made.

A reviewer neither writes nor spawns, so it has nothing to land and gets no branch. It works **in
the worktree of the worker it reviews** instead.

### Reviewers: one per review, in the worker's worktree

In UAT the reviewer started in the project directory, on the target branch, so nobody ran the
tests on the branch being merged. A separate detached review checkout fixed that but cost a
second worktree per review and its own cleanup; the user chose the simpler shape (P-2586).

- `factory_spawn` with `roleId: reviewer` **requires `reviewOf`**: a worker (session id or name)
  that the caller spawned and that has a branch of its own. The reviewer starts in **that
  worker's worktree**, on its branch, and runs the tests the plan needs there (typecheck, own and
  related tests), not the full suite.
- The reviewer has no `factoryBranch`, so the worktree is never its own: the close gate lets it
  close, `factory_merge` refuses it, and closing or crashing it never removes or sweeps the
  worker's worktree or branch.
- **A fresh reviewer per review.** The SM closes the reviewer after its verdict, and a
  re-review after fixes starts a new one, told which review round it is.
- **What blocks.** The built-in brief flags only what has more than a 70% chance of happening in
  normal use, plus data loss, security risks and failing tests. After 2 fix rounds only those last
  three block. Edit it in Settings > Roles.

## Spawning, worktrees and caps

The chain is FM → SM → worker/reviewer, with one exception: while a factory has **at most one sequence and no live sequence manager**, the factory manager runs that sequence itself and starts workers and reviewers directly, cut from and landed on the target branch. A second sequence ends that: Helm tells the FM to start a sequence manager per sequence, and the **first** sequence manager it starts takes over every worker and reviewer the FM was running (`createdBySessionId` and `reportsTo` move to it, and both sides are told). From then on the FM starts only sequence managers.

`factory_spawn {factoryId?, roleId, cliTypeId, planId? | sequence?}` makes the caller
the new session's superior (`createdBySessionId`, plus `reportsTo` so the child
reports to it). It is refused when the caller's role has `canSpawn: false`, and a
child joins the caller's factory (naming a different one is refused). The factory
manager itself is the root: it is made with `session_create` (`roleId` + `factoryId`). From the app it is started by New factory, or by the pane's **Start factory manager** row when a factory has none running; over MCP, `session_create` may start it only for a factory with no manager running and only from a session outside every factory.

**Tool pools.** The user, or the factory manager for its own factory, sets per spawned role (sequence manager, worker,
reviewer), the tools that role may run, each with its own cap (`Factory.toolPools`, e.g.
`worker: [{cliType: 'codex', max: 2}, {cliType: 'claude-code', max: 1}]`; a cap of 0 parks a
tool). Set in the New factory form, editable any time under ⚙ Settings or with `factory_update {toolPools}`
(a role given replaces its pool, `[]` clears it, a role left out keeps its pool); it applies to the
next spawn. With a pool, `factory_spawn` picks the tool (`pickPoolTool` in
`src/session/factory-tool-pools.ts`): the requested `cliTypeId` while it has room, else the first
tool with room, counting that role's live members per tool; it refuses when every tool is at its
cap. Without a pool the spawner's `cliTypeId` is used and is required. `maxWorkers` still caps all
workers together.
Each pool tool may carry an optional **when-to-use prompt** (`prompt`, e.g. "UI and CSS work" or
"long refactors"), written in the tool row in ⚙ Settings or passed in `factory_update {toolPools}`. The spawner
reads the role's pool in `factory_status` before calling `factory_spawn` and passes as `cliTypeId` the tool whose
prompt fits the task; the cap rules above still decide when that tool is full.

**UAT rounds.** Every plan carries its own unit tests and a UAT of its own change; every `uatEvery`
plans landed in a sequence (default 5, `0` turns rounds off) the sequence also gets one wider UAT round
(`src/session/factory-uat.ts`). The sequence manager keeps one open "UAT round" plan in its sequence and,
as plans land, adds to it what a user-level test should check. `factory_merge` counts each landed plan
toward its sequence (`Factory.uatRounds`, per sequence: `landed` and the round's `planId`); the landing
that reaches the cadence messages the sequence's manager (or the factory manager when the sequence has
none). From then `factory_spawn` refuses any other worker in that sequence until the round lands: the SM
starts it with `factory_spawn {roleId: 'worker', planId: <round plan>, uatRound: true}`, and that worker
gets Helm's UAT brief plus the factory's **UAT prompt** (`uatPrompt`: the user's own instructions for
this project, e.g. how to build, launch and what to check). Landing the round, or completing its plan
without a merge, starts the count again. Both settings are in ⚙ Settings and the New factory form, and
in `factory_update {uatEvery, uatPrompt}` (the factory manager may set them for its own factory). The
count is stored on the factory record, so it survives restarts.

### Huddles: several workers on one plan

A hard bug, or a plan with separate parts, may need several workers. The manager adds one to a plan that already has a live worker with
`factory_spawn {roleId: 'worker', planId, joinHuddle: true}`. Without `joinHuddle` a second worker is
refused, which stops accidental double work.

```mermaid
graph LR
    T["trunk"] -->|factory_spawn| L["P-0004-fix-link<br/>lead"]
    L -->|joinHuddle, part| H2["P-0004-fix-link-h2<br/>writes a part"]
    L -->|joinHuddle| H3["P-0004-fix-link-h3<br/>investigates"]
    L -->|factory_sync: conflicts<br/>resolved here| H2
    H2 -->|factory_merge:<br/>the plan stays open| L
    L -->|factory_merge: one commit,<br/>completes the plan| T
    H3 -.->|no commits: factory_cleanup,<br/>the plan stays open| X[closed]
```

- **Who is on the plan, who leads**: the plan's claims, in order; the first live one leads. `planHuddle` in
  `src/session/plan-huddle.ts` is the one place that answers it.
- **In the session list** a huddle is one item that opens the shared conversation ([plan-chat.md](plan-chat.md#a-huddle-in-the-session-list)).
- **For session lists**: `HuddleRecord` (`src/types/factory.ts`), `{ planId, plan, title, sessionIds }` with the lead
  first, built by `huddleRecords` in the same file. The desktop has it in `factory_status` (`huddles`), the phone as `huddle` on the
  `session_list` row of every worker in it. A worker that joins or leaves, a new lead or a new title moves
  all those rows in the [change feed](chat-fan-out.md). It is absent with fewer than two workers and from an older Helm.
- **Branches**: a joined worker has its own worktree and branch, cut from the lead's branch, which is recorded
  on its session as `factoryLeadBranch`. It is named after the lead's branch, also when the plan was renamed since. That field is what marks a worker as joined. `factory_sync` brings
  the lead's branch into it, not the trunk.
- **Limits**: at most 3 workers per plan (`HUDDLE_MAX_WORKERS`), and each uses an ordinary worker slot, tool
  pool place and quota. A due UAT round holds joining back too, except on the round's own plan.
- **Parts**: `factory_spawn {joinHuddle: true, part}` gives a worker its part of the plan and the files that go
  with it. It is in the worker's brief, and in the plan's notebook as a question that worker has taken
  (`src/session/plan-notes/part-note.ts`), so everyone sees who has what. The merge sets the note aside; a
  worker that closes without one returns it to the pool. It is not a fact, because an assignment is no
  knowledge to keep after the plan. `partNoteId` names the open question the part answers, usually one from the
  huddle request: the part's note replaces it, and it is set aside. Without `part` a worker investigates and its notes are the result.
- **A joined worker merges into the lead**: `factory_merge` on it makes a merge commit in the lead's worktree,
  then removes the joined worktree and branch and closes the worker. It does not complete the plan, count
  toward a UAT round or push, and its merge log entry has no `planId`. `plan_complete` by it is refused.
- **Conflicts stay in the joined worker's worktree**: its branch must contain the lead's before it merges, as a
  lead's must contain the trunk. If not, the merge is refused and the worker calls `factory_sync`.
- **The lead's own work is never touched**: the merge is refused, with nothing changed, while the lead is
  mid-turn (with the usual wait and idle message), has uncommitted changes or an open sync, or has a reviewer
  testing in its worktree. The lead is frozen during the merge and goes on afterwards. A lead whose session is
  gone does not stop the merge while its worktree is there, unless it left uncommitted work.
- **Nothing of a joined worker is lost**: `factory_merge` and `factory_cleanup` refuse while it has uncommitted
  changes or new files, naming them (ignored files are build output). `factory_cleanup` also refuses one with
  commits, and closes one without; the plan stays open. The files are checked again right before the
  worktree is removed, and the same holds for a joined worker that crashed or is already closed.
- **Nor of a lead**: `factory_cleanup` refuses a lead, open or closed, while another worker leads next or already
  works on its branch. Without commits the branch would count as landed, and the folder would go with its new files.
- **One review**: a reviewer is refused for a joined worker, and for the lead while a joined worker has commits
  it lacks. Order: merge the helpers, then review, sync and land the lead.
- **Known limit**: a file that a left-over process writes into a joined worker's folder after its session was
  closed and the folder was checked clean is lost.
- **The lead lands for everyone**: its `factory_merge` is refused while a joined branch has commits it lacks,
  naming the worker (or the branch, if the worker crashed). Joined workers with no commits do not hold it up;
  the result lists them, to be closed. The landing commit has a `Helm-Landed` trailer for every joined branch
  still there, so the sweep can prove that one a locked folder kept alive has landed, and deletes it.
- **A joined worker that crashed** keeps its branch; the next worker that joins takes it up again.
- **If the lead goes**, the next worker takes over; see below.

- **When to huddle**: for parts that can be written separately in different files, for a hard bug with several
  possible causes (each worker tests one), or when the lead is still stuck after its own attempts. Not for a
  small plan, nor for parts that edit the same files. The briefs of the worker, the sequence manager and the
  factory manager say so (`HUDDLE_WHEN` in `src/session/role-manager.ts`).

#### When the lead goes

A lead goes by a crash, an exit, or `session_close`, which is allowed only while another worker of the huddle can
take over. A CLI switch or the lead's own landing is no change of lead. The logic is in `src/session/huddle-handover.ts`.

```mermaid
sequenceDiagram
    participant N as Next worker (-h2)
    participant H as Helm
    participant M as Manager
    H->>N: you lead now: commit, then factory_sync
    H->>M: who leads next
    N->>H: factory_sync
    H->>H: merge the lead's branch into -h2 (conflicts are resolved here)
    H->>H: lead's branch moves forward to -h2, worktree switches to it, -h2 is deleted
    H-->>N: the lead's branch is yours
    H->>M: review and land that session
```

- **Who**: the first live joined worker by claim, once no live session is on the lead's branch (`nextLead`). Nothing
  is stored, so it holds after a restart: the worker's role text says it at every start and prompt until it has taken over.
- **The branch keeps its name** and only moves forward, to the commit the new lead's worktree already stands on. No
  file changes, its CLI goes on, and the other helpers, the review and the landing work as before. Until the
  takeover nobody can join or land. The new lead's folder keeps its `-h2` name.
- **The old lead's worktree** is removed when it is clean. With uncommitted changes, new files or an open merge it is
  only detached from the branch: no file is touched, and Helm names the folder and the files to the new lead and
  the manager. It stays until somebody removes it. The reply of `session_close` names the files too (`changeOfLead`).
- **A reviewer in the old worktree** holds the takeover until it is closed.
- **Cut off halfway**, the next `factory_sync` finishes it.
- **Nobody left to take over**: the next `factory_spawn` on the plan takes the branch up, in the folder it is in.

**When only the lead's CLI ends** (a crash, a kill, `/exit`) and the shell in its terminal lives on, the lead does not
change by itself: the user may resume the CLI in that shell at any time, and then two sessions would work on one branch.
Helm tells the lead's manager instead, once, with the steps: `session_close` on the lead, after which the next worker
takes over as above. `src/session/huddle-lead-watch.ts` asks the operating system every 30 s whether the shell has a
process under it, only while a huddle has somebody to take over. Two looks in a row must agree, so a quick quit and
resume goes unnoticed. The refusal of `factory_cleanup` names the same steps while the lead's session is open.

**The user can write to a plan** ([plan-chat.md](plan-chat.md)). The message goes to the sessions on it, and its
sequence manager gets a copy; without one, whoever started those sessions does. The copy asks for nothing, but the
manager must give no order that goes against it.

#### Asking for a huddle

A worker cannot start sessions. The lead of a plan asks its manager with
`factory_huddle_request {why, workers, questions}`: `workers` is how many more it wants, `questions` the open
questions or separate parts. All of it is in `src/session/huddle-requests.ts`.

```mermaid
stateDiagram-v2
    [*] --> Waiting: factory_huddle_request
    Waiting --> Waiting: a worker joins, more still wanted
    Waiting --> [*]: the last one wanted joins (factory_spawn joinHuddle)
    Waiting --> [*]: factory_huddle_decline
    Waiting --> [*]: plan done, archived or deleted
    Waiting --> [*]: the worker closed, or left the plan
```

- **It starts nothing.** Helm sends one message to the worker's manager, and to nobody else. The worker keeps
  working. If the manager cannot be reached, the request still waits.
- **The questions are notes** of kind `question` in the plan's notebook, where the workers take them from. The
  request keeps only their ids. They stay when it ends.
- **It waits on the factory** (`Factory.huddleRequests`, one per plan, saved in `factories.yaml`), so it survives
  a restart. `factory_status` shows it as `huddleRequests`: plan, who asked (`askedBy`), why, how many workers
  are still wanted, since when. The field is absent when there are none.
- **Accepting** is adding the workers. With one free slot the manager adds one, and the rest keeps waiting.
  Who asked and why then stays on the plan (`PlanItem.huddle`) until fewer than two sessions are on it, also
  after a restart. The plan card shows it, and `factory_status` as `huddles`: plan, lead, number of workers,
  `askedBy`, `why`. A huddle the manager starts unasked has no `askedBy` and `why`.
- **Declining** is for limits, quota, or parts that edit the same files (`because`), always with a `detail`. The
  worker gets both. Only the worker's own manager or the factory manager can decline.
- **Refused**, before any note is written: a session that is no worker, a joined worker, more workers than the
  plan has room for, and a second request on the same plan.
- A CLI switch hands the request to the worker's replacement.

### Investigators

A worker that is stuck calls a stronger model itself: `factory_investigate {question, tried, huddle?}`. Code:
`investigate` in `helm-factory-service.ts` and `src/session/factory-investigations.ts`.

```mermaid
sequenceDiagram
    participant W as Worker
    participant H as Helm
    participant I as Investigator
    W->>H: factory_investigate
    H->>I: starts in the worker's worktree
    H-->>W: at once, the worker keeps working
    I->>H: factory_investigate_answer
    H->>W: the answer, as a message and a note
    H->>I: closes
```

- **The pool is the permission.** Only the user sets the `investigator` tool pool (⚙ Settings → Investigators); a
  factory manager's `factory_update` may not. An empty pool means nobody can call one, and workers are not told
  about it. The caps limit how many run at once; the quota cap holds too.
- **No worker slot**: it is outside `maxWorkers`, or a full factory could not help its stuck worker.
- **It is the worker's child** and stands in its worktree, so it sees uncommitted work. It is closed when the
  worker lands, is parked, is cancelled or closes. One per plan.
- **Huddle**: with `huddle: true` it also claims the plan, so it shares the notebook and conversation, and stays
  until the worker can go on. The worker leads and writes the fix either way.
- **The answer** reaches the worker first; if that fails the investigator stays and can try again. The note is of
  kind `guess`: nobody has checked it. One that closes without an answer is reported to the worker.
- A manager starts one for its own worker with `worker`. `factory_spawn` refuses the role.

### Parking and cancelling a worker

| | `factory_park` | `factory_cancel` |
|---|---|---|
| For | a blocked worker | work that is not wanted |
| By | the manager that spawned it | the factory manager, or the manager of the plan's sequence |
| Worktree and branch | kept, uncommitted files too | deleted, landed or not |
| Plan | blocked, with the reason | blocked, `Cancelled: ...` |
| Next `factory_spawn` | goes on in the same worktree | starts from a clean branch |

- **Parked plans** are kept in `Factory.parked` and shown by `factory_status`. The branch is recorded, so a plan
  renamed meanwhile still finds its work. Managers are told to follow them up before any new plan.
- **Cancelling takes two calls.** The first changes nothing and lists the commits and files only this work has. The
  second passes the branch name as `confirm`. Helm logs each deleted branch's tip, so commits can still be
  restored from git for a while; files never committed cannot.
- `factory_cancel` takes `sessionId` or `planId`. A worker that joined a huddle goes alone; otherwise everyone on
  the plan goes. A lead with others on its plan cannot be parked.
- The rules for managers and workers are in `role-context.ts`, not in the briefs, so an edited brief has them too.

**Context limits per role and tool.** In ⚙ Settings and the New factory form, each member tool row (and the
factory manager's tool) takes its own amber/red token limits (`Factory.contextLimits`, role → tool →
`{amber, red}`); blank = the CLI type's own. They win over the CLI type's limits everywhere a member's
context level is judged: the row ring, the AMBER/RED alerts injected into the CLI, `session_get`/`session_list`,
and the phone badge (`resolveContextLimits(cli, window, factoryContextLimitsFor(factory, session))` in
`src/session/context-limits.ts`). They are kept apart from `toolPools` because the factory manager has no pool
and a manager's `factory_update {toolPools}` must not touch them. `factory_create` and `factory_update` take
`contextLimits` too (role → CLI type id or name → `{amber, red}`; a role given replaces its limits, `{}` clears
them), but only for the user or a session outside any factory, so no AI in a factory can raise its own ceiling.
The factory manager's tool is picked when it is started: `session_create {roleId: "factory-manager", factoryId, cliType}`.

**No polling.** Managers wait by ending their turn; a member's message wakes them (`FACTORY_AUTONOMY` in
`src/session/hooks/role-context.ts`). Terminal reads of an LLM session are limited to one per target per 5 minutes for every
session; a shell has no limit (see [helm-mcp-protocol.md](helm-mcp-protocol.md#reading-session-output)).

```mermaid
sequenceDiagram
    participant P as Parent session
    participant H as Helm
    participant G as git
    P->>H: factory_spawn(worker, plan P-0004)
    H->>H: caps: maxWorkers, weekly quota under 85%
    H->>G: worktree add -b P-0004-slug (from the trunk)
    H->>H: worktree becomes a project directory
    H->>H: spawn in the worktree, claim the plan
    H-->>P: sessionId, worktree path, branch
```

- **Names**: `P-<plan number>-<slug>` for work on a plan. Two factories on one
  project cannot clash: if the branch, the path or a registered worktree already
  exists, the spawn is refused and nothing is touched.
- **Where**: beside the repository (`<repo>.helm-worktrees/`), so the working tree is
  never written to. While it lives the worktree is registered as an extra directory
  of its project, which is what lets the working-directory gate, project grouping and
  plan claim treat it like any project folder; it is removed again at merge.
  A CLI still exiting can hold the directory, so git unregisters it but a shell stays (UAT U20),
  and a crash or a halfway teardown can strand a directory WITH content. Helm reconciles the root:
  after every merge or `factory_cleanup` (a worker's or a sequence's land; the `reconcile` step) and
  whenever a factory member session closes. A directory under the root that `git worktree list`
  does not list and no live session works in is an orphan: an EMPTY one is deleted, one with content
  is moved to `<repo>.helm-worktrees-quarantine/<name>-<timestamp>` and never deleted by Helm, so
  retained evidence survives for the user to review and delete. The exception is a worktree Helm had
  checked and could not delete: with a [trash folder](trash-folder.md) set, it goes there. Project directory entries under the
  root whose folder is gone are dropped (entries elsewhere, e.g. an offline drive, are left alone).
  `factory_reconcile {factoryId}` (user or factory manager) runs the same pass on demand and lists
  the registered worktrees and the session in each. Managers never clean these up by hand.
- **Leftover branches**: the same pass deletes a plan branch (`P-<n>-...`; any other name is never
  looked at) that a merge could not, or that a stopped plan left without work. All of this must hold,
  read anew right before each delete, inside the repository lock that every profile shares:
  - Helm made it. Git alone answers that, as the session may be long gone: the target carries the
    `Helm-Landed` trailer with exactly its tip, or its oldest reflog entry is
    `branch: Created from refs/heads/<target>` (Helm cuts from the full ref; `git branch x main` by
    hand records `main`). An expired reflog is no proof.
  - Its work has landed on the target branch of a factory in this repository.
  - No worktree has it checked out, and its directory is gone or EMPTY.
  - No session, live or dormant, is recorded on it, and no factory lands on it. A recycle bin entry
    does not count: a factory session cannot be restored.

  In doubt it stays, and `factory_reconcile` gives the reason in `branches.kept`. The delete names the
  tip it proved, so a commit made meanwhile makes git refuse it. The tip is logged
  (`git branch <branch> <tip>` restores one). Remote branches are never touched.
- **When it runs again**: a directory still held is retried after 1, 2, 4 and 8 seconds, then every
  2 hours while something is left. The timers are in memory only: Helm sweeps the repository of every
  factory once at start, after its sessions are restored, and finds the leftovers in git and on disk.
- **Caps**: `maxWorkers` is per factory and counts live `write:worktree` sessions.
  The quota cap is per ACCOUNT, read from the profile's quota ledger (`quota-scope.ts`: a CLI
  type's provider and config home; several CLI types can share one account): a current reading
  pauses new work at weekly >= 85% or five-hour >= 90%. A reading that is stale, invalid (a window
  already reset) or missing does not lift the cap: at most one worker runs on that account until
  a reading arrives. A CLI type with no subscription quota is not capped.
- **Rollback**: if registering the directory, starting the process or claiming the plan
  fails, the session, project directory, worktree and branch are removed again, each step on its
  own (one failure strands nothing the others could remove) and with the same Windows lock retry
  as a merge.
- **Home by role** (`branchHome`): a manager's workers are cut from and landed on the target branch,
  unless Helm recorded a branch of its own for it (an older `S-` one), whatever it has checked out.

### Folder trust for new worktrees

Every worktree is a brand-new folder, and trusting a parent folder does not cover a child, so
every member's CLI opens on its folder-trust prompt. Claude Code's defaults to *No, exit*: before
this, the member's first prompt was delivered into it and its Enter quit the CLI.

```mermaid
flowchart LR
    O[PTY output] --> S[rendered screen<br/>TerminalScreenBuffer] --> W[StartupPromptWatcher<br/>startup-prompt-rules.ts]
    W -->|blockedOn: startup-prompt| G[delivery gate<br/>PtyManager.deliverText]
    G -.holds.-> P[first prompt, context text]
    W -->|blocked event| F{dialog shows the folder<br/>Helm started the session in?}
    F -->|yes| A[steer to the least persistent yes,<br/>Enter only once seen selected<br/>log: trusted folder dir for name]
    F -->|no| C[tell the creator / alert]
```

- **Every session** is protected: while a startup prompt shows, text deliveries wait (payload and
  submit both), and `session_send_text`, or `session_send_input` with an Enter, is refused with
  "*name* is showing a startup prompt …; it must be answered first". Bare keys sent with `session_send_input` still pass; a key inside text Helm
  delivers itself (a first prompt starting with `{Down}`) waits like the text.
- **The first prompt waits for readiness.** For a CLI with hooks the gate also holds text until its
  `SessionStart` hook (or the 60-second startup window): a prompt sent a second after spawn lands
  before the dialog paints, and its Enter would answer the dialog. Before each write and each submit
  the gate re-reads the screen, so a hook that arrives while the dialog still shows releases nothing.
  **Codex** sends `SessionStart` only with its first turn, but it has its own ready sign: the control code
  `ESC ] 7501 ; state=idle:app=codex`, seen in Codex 0.178.0 just after its conversation exists, on a fresh start and on a resume. Its input box shows
  earlier and keeps what is typed, but a prompt submitted before the conversation exists is lost (P-3141). So Helm
  holds the first text, the start-up rename included, until the first such code after each start
  (`src/session/codex-idle-sign.ts`). Without it the text goes out 20 s after Codex turned bracketed paste
  on, or after the last answered prompt, and the log says `no idle sign`. What the user types is never held.
  For Codex only an open choice still holds text after that. A CLI that reports nothing is held until its screen has
  settled: bracketed paste on, 300 ms without output and no prompt on a fresh read (UAT round 5: a dialog painted
  just after the text went out took its Enter). One that never turns bracketed paste on is released after 5 s of silence. After an answered
  prompt the wait starts again; the 60-second window ends it in any case. Plain shells are not held.
  Activity never marks a CLI ready: Helm's own first-prompt keystrokes are activity (UAT U14).
- **A first prompt Codex dropped is typed again, once.** Codex can lose a prompt typed while it starts. When no
  submit hook confirms the first prompt, `src/session/lost-prompt.ts` judges the screen. The whole prompt goes out
  again only when the input box is empty (or shows just Codex's placeholder), no busy hint or choice shows, its
  opening is nowhere in the last 500 rows, and the session's hooks are installed but none has fired (any Codex hook
  means a turn began). While the box holds the prompt, several rows of a tall one or Codex's
  stand-in for a long paste (`[Pasted Content 2079 chars]`), Helm repeats Enter only. Any other text gets nothing: it
  is the user's own draft, or only the prompt's last characters, which would start a turn about nothing. In every
  other case Helm repeats Enter only.
- **An open choice outlasts the window.** While a prompt shows, known or recognised by its shape
  ([pattern-matcher.md](pattern-matcher.md)), text stays held however long nobody answers. The start-up
  rename and its second Enter pass the same gate, on a fresh start and on a resume. Cancelling the
  start-up (the session closed, a resume fell back to a fresh spawn) also ends a hold: nothing held is
  written afterwards.
- **A CLI that quits while its start-up is held ends that start-up.** The PTY then runs the bare shell,
  so the remaining init items and the context text are dropped, and chat messages queued behind the
  start-up fail with an error instead of being typed there. The same holds for a CLI that quit at a
  prompt before anything was waiting: automatic text is refused until a CLI runs there again. One that
  got past its start-up and quits later is not affected. Refused text includes chat; the desktop
  terminal and the paired phone's Terminal still reach the shell. Known gap: a CLI that reports
  `SessionStart` with its prompt still open, then quits and clears the screen before it turns bracketed
  paste off, is taken for one that got past it. A delivery already waiting is still stopped.
- **Held texts stay separate messages.** The rename and each init item take the session's delivery lock
  like any other text, so texts released together are each submitted before the next is typed.
- **Messages come after the first prompt.** What other sessions, desktop Chat and the phone send during
  start-up queues behind the first prompt, each as its own message. While Helm is answering the startup
  prompt another session's message waits; once the prompt is left to the user it is refused, also when it
  was already waiting.
- **It is visible**: the session row reads *Waiting*, and `session_get` / `session_list` carry
  `blockedOn: startup-prompt`. The mark is never saved, so a restart starts without it.
- **Folder trust** is answered, for ordinary sessions and factory members, only when the dialog shows the
  session's working directory. A member must also be in the factory repository or a Helm worktree, and its
  dialog may show that repository instead. Helm logs factory answers as trust events. A CLI type without a
  provider gets the same answer for the Claude and Copilot dialogs. Any other folder, or none, is left to
  the user with an alert. The paired phone's Terminal stays interactive while queued messages wait for
  startup.
- **Reading the folder.** Only the live dialog counts, from its title to its options, so a shell line above
  it does not. A long path wraps, at the edge or at a space, and text can follow it without a gap. Helm
  reads the rows every way they can be read; when another reading is an existing folder too (`X:\repo` with
  `-old` on the next row), it is unclear which is meant and Helm presses nothing.
- **Codex names no folder.** Its dialog is answered only for the CLI Helm started, while that CLI has not
  quit, and only when its command line does not go elsewhere (`-C`, `--cd`, a `cd` before it).
- **Trust choices** are Claude *Yes, I trust this folder*, Codex *Trust and continue* and
  Copilot CLI *Yes* for this session.
- **Never a blind Enter** (UAT U14b). Sent on the dialog's first paint, Claude's arrow was lost
  and the Enter confirmed *No, exit*. So one loop reads the rendered screen until it is unchanged
  for three reads, then: prompt gone → nothing to press and no alert; the row carrying the
  cursor glyph (`selectedMarker`) reads as `acceptOption` → Enter; otherwise one `moveKey` and
  read again. The screen is re-read before every move (a wrapping list is never overshot), at
  most three moves. Copilot has no `moveKey`: its default *Yes* is verified, never steered to.
  When the selection can't be verified, Helm presses nothing and alerts as for any session.
- **A dead dialog is not a prompt** (UAT U14d). After *No, exit* and a relaunch in the same inline
  terminal, the old dialog stays on screen above the exit text and the new CLI. A match counts
  only with at most four non-blank lines below it, so content below clears `blockedOn` and
  deliveries flow again. Nor does a match above the CLI's idle composer count: a resumed conversation
  can quote "Trust and continue".
- A prompt still showing 30 seconds after an answer is left to the person: Helm does not press again.

## Merging and the close gate

Workers send their manager a short handover covering **What changed**, **What we learned**,
**Dead ends** (what they do and do not rule out), and **Untested**. Managers pass this
text in the optional `handover` field. Helm saves it alongside the merge line for direct
follow-ups. Without text the merge can still land, the merge line remains available,
and the result includes `handoverMissing: true`.

`factory_merge {sessionId, handover?}` is callable only by the session that spawned the target
(its `createdBySessionId`). It lands the branch Helm **recorded** for the child
(`factoryBranch`) on the target branch, in the main checkout, then closes the child, removes its worktree and branch,
and completes a worker's plan. Each step is reported. Preconditions fail loudly before
anything changes: the child's worktree is on a different branch than the recorded one (or
detached), it is not idle, it has uncommitted changes to tracked files, it still has live sessions branched
from it, it is **behind the target branch**, or the main checkout is on another branch or has
tracked changes (Helm never switches the user's branch or lands over their work). A sequence
manager has no branch: the refusal names `factory_remove_sequence` or `session_close`.

- **One commit of an up-to-date branch**: inside the repository mutex, the target must already be an
  ancestor of the branch; if not, the refusal says to have the worker call `factory_sync`, re-run its
  tests, and merge again. So the landed tree is exactly the branch's tree, the one that was tested,
  and no conflict is possible. Helm writes that tree as a commit on the target (`git commit-tree`,
  titled `P-1234 <plan title>`) and fast-forwards the checkout to it, so a failure in between leaves
  the checkout untouched.
- **Landed is proved, not assumed** (`isLanded`): a squash leaves no ancestry, so the commit carries
  the trailer `Helm-Landed: <branch> <tip sha>`. A branch has landed when its commits are in the
  target, or the target has that trailer for the branch's **current** tip. Retry, forced removal,
  branch deletion, `factory_cleanup` and the close check all rest on this one proof, so a commit made
  after the landing keeps the branch.
- **Nothing to land**: a branch with commits whose files equal the target's is refused with a
  reason; no empty commit is made and the branch is kept.

- **The recorded branch**: what is merged and deleted is `factoryBranch`, never whatever the
  worktree happens to have checked out. A child that moved to another branch is refused.
- **Frozen and idle**: the child must not be mid-turn (its dot is not green), and Helm freezes it
  (the existing `frozen` flag: it accepts no input) while it merges, so nothing is committed under
  the merge. It is thawed again on a conflict or any refusal, so it can take the sync message;
  a child the user had frozen stays frozen.
- **Waiting for idle (UAT U21)**: a child still mid-turn is waited for, up to 45 s (the caller's
  tool call blocks meanwhile, and CLI tool timeouts can be short), driven by `session:updated`, not
  polling. If it is still working, the refusal says Helm will message the caller, and Helm does, once,
  the next time the child goes idle (`"<child>" is idle: call factory_merge again`, sent as the child).
  Why: telling the child "finish and stop" makes it active again, so an immediate retry always
  refused and both sides then waited for a signal nobody sent.
- **Empty is not merged**: a branch whose tip is still the commit it was cut from (recorded at
  spawn, `factoryBaseSha`) has no work: `factory_merge` refuses it instead of reading "already part
  of the parent" as a merge that landed, and closes, removes and deletes nothing. A merge Helm made
  is recorded (`factoryMergedSha`), so a retry after a half-done cleanup still finishes.
- **Untracked is not work**: untracked files in the child's worktree (a test run's `__pycache__`)
  never block a merge; they are listed in an `untracked files` step as a note.
- **Links are cut first**: before Helm deletes a worktree or moves one to the quarantine or the trash
  folder, it removes every junction and symlink in it, at any depth, each the link itself. Without that,
  `git worktree remove` (with or without `--force`) and Electron's `rmSync` empty the folder a junction
  points to, such as the main checkout's `node_modules`. If a link cannot be removed, or a folder in the
  worktree is a mounted volume, no file is deleted or moved, and the step or the log says why. When the
  removal or move is then refused, the links are put back. A link made while git is already deleting is
  not caught: the session is closed first for that reason.
- **Forced removal only when nothing is lost**: once the branch has landed and the
  worktree has no tracked changes, the worktree is removed with `git worktree remove --force`, so
  untracked and ignored leftovers go with it; the `remove worktree` step lists what was dropped
  (first 20 paths, then "and N more"). Otherwise the removal is plain, and git refuses it over work.
- **Plan already done**: a worker that marked its own plan done is fine; the `complete plan` step
  reports it was already done. Helm preserves the original notes and completion time and
  appends the merge line and handover once, even on a retry.
- **Retry**: every step after the merge is idempotent. If a call died after the merge landed, the
  next `factory_merge` finds the branch already landed and finishes the cleanup.
- **Merge log**: what `factory_merge` did is recorded on the factory (`merges`, the
  last `MERGES_KEPT` = 20, persisted, shown on the floor), a union on `state`:
  `merged` `{from, into, sha, push, at, planId?, error?}` or `conflict` `{from, into, files, at, planId?}`.
  A branch has at most one open conflict entry: its next entry (landed, or conflicting again)
  replaces it. Entries saved before conflicts were logged load as `merged`.
  `push` is mapped once, from the push step: `ok` (pushed), `failed` (push errored, `error` says
  why), `local` (not the target branch, or the push was skipped, e.g. no upstream, with the reason
  in `error`), `off` (`pushToRemote` off). It is recorded by Helm itself, so no agent can claim a
  merge that did not happen. A failed push is the factory manager's to fix with `factory_push`;
  there is no user Retry.
- **Serialised**: merges, worktree creation and removal in one repository run one at a time
  (an async mutex per repository), and `factory_spawn` runs one at a time per factory, so two
  callers cannot both take the last worker slot or fight over git's index lock.
- **The main checkout**: a manager lands on the target branch in the user's own checkout,
  so Helm needs it **on `targetBranch`, with no uncommitted changes to tracked files**. Helm
  never switches branches or stashes for the user. When it is not ready, `factory_merge`
  changes nothing and its error tells the manager to `factory_ask` the user, naming exactly
  what to do (switch back to the branch, or commit/stash); the manager retries afterwards.
- **Conflict** (only around an older `S-` branch): the merge is aborted, the files are returned and
  logged (a `conflict` entry), and everything stays as it was. The result names the next step: a
  worker syncs; a sequence manager, which never edits, spawns a worker to resolve it.
- **Push**: only a merge that lands on the factory's `targetBranch` is ever pushed,
  and only when the factory has `pushToRemote` on. A push failure is reported and
  does not undo the merge or the cleanup. Factory roles cannot push themselves; the
  hook policy denies raw `git push`, so Helm is the only pusher.
- **Push** (`factory_push`, factory manager only, refused while paused): callable any time, so
  progress on the target is saved on the remote rather than lost, and the retry after a failed
  push. No role may fetch or write the main checkout, so Helm does the "rebase" itself, as a
  merge: fetch the branch the target tracks from the recorded URL, merge it into the target
  (`--no-ff`, with `factory_merge`'s clean-checkout checks; never a rebase, so landed commits are
  not rewritten), then the same push step. Every `failed` entry takes the outcome. A conflict
  with the remote is aborted, the entries stay `failed`, and the result tells the manager to
  `factory_ask` the user, since the conflict is in the user's own checkout.

```mermaid
flowchart LR
    M[factory_merge onto target] -->|push failed| F[merge log: push=failed<br/>floor banner]
    F --> P[FM: factory_push]
    P -->|fetch + merge remote, push| OK[push=ok]
    P -->|remote conflicts| A[FM: factory_ask the user]
```
- **Order**: the session is closed before its worktree is removed (a live process
  holds its working directory on Windows), with retries while the lock clears. Closing it
  *last* would be tidier for retries but cannot work on Windows, and the PTY exit handler removes
  the row anyway; `factory_cleanup` is the answer to a cleanup that stops after the close.
- **`factory_cleanup {sessionId}`**: for a merge or spawn that stopped halfway. Callable by the
  user or by the session that spawned it, idempotent, and it never discards work: it stops the
  session if it is still open, removes the worktree (forced only for a landed branch with no tracked changes, as above; otherwise git refuses one with uncommitted work),
  and deletes the branch only once it has landed. A folder with files that git no longer lists is deleted
  only when this Helm run began its removal after that check; any other goes to the quarantine, since
  its files cannot be checked. The session may already be
  closed: the recycle bin keeps `factoryBranch`, `createdBySessionId`, `reportsTo` and `surfaced`
  of a factory member, which is what it works from (and what a restore puts back). A bin record
  is data, so a directory that is not one of Helm's worktrees of the project is left alone.
- **Huddles**: only the lead lands; a joined worker merges into the lead's branch
  ([above](#huddles-several-workers-on-one-plan)).
- **Close gate**: a session whose own worktree still exists, clean or dirty (it runs no git: it
  is asked inside a synchronous removal on the main process), cannot be closed, and the refusal
  names `factory_merge`. It fails closed: if the session's factory or project is gone while its
  worktree is still on disk, it cannot be closed either (restore them, or use `factory_cleanup`). It lives in one place,
  `SessionManager.setCloseGuard`, which every user-driven close ends in: the desktop UI
  (`session:close`, `session:remove`, a terminal `pty:kill`), the phone and MCP
  (`session_close`). Only a process that already exited (`force`) and Helm's own cleanup
  (`skipCloseGuard`: merge, rollback, switch CLI) pass. It is scoped to factory sessions with
  a branch of their own; adhoc sessions, a factory manager and reviewers close as before. A
  sequence manager has no worktree, but while a worker it spawned has one it cannot be closed
  either: only the spawner can land that worker.

### Syncing a branch with the trunk

`factory_sync {sessionId?}` brings the branch a member lands on into the member's own branch. There
is no branch argument: it is the trunk, or the `S-` branch for a worker under an older sequence
manager. The member calls it for itself, or the session that spawned it names it. Helm runs git,
since the hook policy denies a CLI its worktree's git metadata.

- A branch with no commits of its own is fast-forwarded (and `factoryBaseSha` moves along, so it still
  counts as empty); otherwise it gets a merge commit. Never a rebase or reset. Up to date is a success.
- Refused with uncommitted tracked changes, off the recorded branch, while a reviewer is testing in
  that worktree, and, when the parent calls, while the member is mid-turn (with the same idle notice
  as `factory_merge`).
- **Conflicts**: a worker that synced itself is left with the merge open; it edits the files and
  `factory_commit` concludes it, refusing while one of the files that conflicted still has markers.
  For a parent or a manager, which cannot edit there, the merge is undone and the files returned.
- A sync that had conflicts, or touched files of the plan, is reviewed again before landing.

## The messaging boundary and ad hoc members

A factory is **sealed both ways**, with one door for messages, by one function (`canDeliver`, in
`factory-messaging.ts`) that every inter-session send asks: `session_send_text`,
`session_send_input`, `session_clear` / `compact` / `quick_compact`, another
session's draft, and session_send_text to a named session.

| Sender | Target | Result |
|---|---|---|
| the user (desktop, phone, chat, scheduler) | anyone | allowed: the user is not a session |
| outside any factory | its factory manager (any factory) | allowed by text, raw terminal input or draft; clear, compact, close, rename and the like stay refused |
| factory manager | a session outside every factory | allowed by message or raw terminal input, unprompted; control (close, clear, rename...) stays sealed |
| factory manager | a helper of its own factory | allowed, control and close included; another factory's helper is a session outside every factory |
| any factory member | a shell outside every factory | allowed, control and close included: a shell is a tool, not a party to the seal |
| factory manager | another factory's factory manager | allowed by message or raw terminal input. Managers coordinate cross-factory dependencies directly |
| outside any factory (or another factory, or a Fleet peer) | any other factory member | refused: *only its factory manager is reachable from outside factory X* |
| any other factory member | a session outside its factory | refused |
| role session | role session, same factory | allowed |
| attached ad hoc member | factory manager / sequence manager | allowed |
| factory manager / sequence manager | attached ad hoc member | allowed |
| attached ad hoc member | worker / reviewer / another attached member | refused |
| worker / reviewer | attached ad hoc member | refused (report to your superior) |
| the voice operator (role `operator`) | anyone | allowed: it speaks for the user |

How a send is checked: the target is resolved **once** (an id first, then a unique name; an
ambiguous name is refused) and that session is both checked and delivered to, so a session
renamed to another's id cannot intercept it. Names of factory members can be changed only by the
user or by the member itself. A `fleet:` sender address is honoured only on a call that came in
through the peer proxy; a local session typing one is still itself. A send forwarded to a peer
(or to a remote row) leaves the machine, so it passes the boundary first.

Scheduled tasks and MQTT rules created by a session deliver **as that session**: a direct target
must pass the same check as a send (itself, or its own factory), and a factory member may not
make a delivery that spawns or respawns a session (it would be unconfined and outside the
factory). Retargeting an existing task or rule is held to the same rule.

An **attached ad hoc member** is a normal session with `factoryId` set (`factory_attach`,
or the same service method from the UI): role `adhoc`, full write access, no worktree,
no close gate, no role enforcement. It exists so the user can reach the managers from
a normal session. It cannot spawn factory roles, and nothing can self-attach: only the
user or a manager of that factory attaches one.

## Status, and reaching the user

After Helm relaunches, each restored factory manager gets one message about two minutes later (scheduler direct mode, the same path as a restart self-resume): Helm restarted, check `factory_status`, re-ping members cut off mid-task. Only the manager knows who was mid-turn, so the notice goes to it alone (`factory-restart-notice.ts`).

`factory_status` (MCP) and `factory:status` (IPC) return one shape, `FactoryStatus` in
`src/types/factory.ts`: per factory its settings, `workerCount`, `readyCount`
(startable plans of the project), `intake` / `intakeCount` (see Intake below), `paused`,
the open `asks` (oldest first) and the last few `settledAsks`, open `huddleRequests` and running `huddles` (see Asking for a huddle), and `members` nested by who spawned whom (roots: the factory
manager and attached ad hoc sessions). Live state (dot, mission, ETA, preview) is not
repeated: the UI joins on `sessionId` with the session store. `factory:changed` pushes
the same shape, debounced, when a factory or a member's session changes. The desktop uses
that push only as a sign to call `factoryStatus` again, and does so on each session list
refresh too: a push can arrive late, and its content would then be out of date. The IPC
domain is `factory` (`factoryStatus`, `factoryRoles`, `factoryCreate`,
`factoryUpdate`, `factoryDelete`, `factoryAttach`, `factorySetPaused`, `onFactoryChanged`).

### Intake

Intake is **derived, never stored**: the project's startable plans (the same
`getStartableForDirectory` list `readyCount` counts) that no sequence, claiming session or
operator task owns yet, oldest first. `intakeOf` in `src/session/factory-status.ts` is the one
selector; `intake` items are `{planId, title, dirPath, queuedAt}` and `intakeCount` is its length.
Every factory on a project sees the same intake. The factory manager allocates an item with the
existing `sequence_assign` (after `sequence_create` when it needs a new sequence) and tells that
sequence's manager; the plan then has a `sequenceId` and leaves the intake. No factory tool exists
for it.

The intake is the factory manager's view (factory_status). The pane does not list it: the user
hands work to a factory by **sequence**, through the pane's sequence picker (`factory:add-sequence`,
the same rule as `factory_add_sequence`); see [factory-pane.md](factory-pane.md).

```mermaid
flowchart LR
    P[new plan, startable] -->|no sequence / session / task| I[intake]
    I -->|FM: sequence_assign| S[sequence lane]
    S -->|SM: factory_spawn worker| W[worker claims plan]
```

### Sequences: handed over and counted

A factory is made of its sequences, and it **keeps a persisted list** of them
(`Factory.sequenceIds`). The usual flow: an agent outside any factory (or the user) builds a
sequence, then hands it over with `factory_add_sequence {factoryId, sequenceId}`. Allowed for the
user, any session outside a factory, and that factory's own manager; members of other factories are
refused. The sequence must belong to the factory's project; re-adding is a no-op. Helm tells the
factory manager "New sequence <title> (<id>) queued by <caller>". `factory_spawn` of a member whose
plan has a sequence adds that sequence too. Every add and refusal is logged with who and why.

A factory's sequences are its list **plus** the sequences of plans its live members hold, so a
sequence stays counted (x/y) after its manager and workers close. One rule,
`src/session/factory-sequences.ts`, serves the desktop board and the phone's `factory_summary`;
a listed sequence with nothing done counts as open (0/1).

**Removing a sequence** by an agent (`factory_remove_sequence {factoryId, sequenceId}`) uses the factory close rule
(`src/session/factory-close.ts`) scoped to that sequence; `factory_close_check {factoryId, sequenceId}`
shows the same checklist. The sequence's members are the members holding one of its plans plus its
sequence manager (the session whose `factorySequenceId` is the sequence; one without it is matched by
its `S-<slug>` branch or by having spawned a holder of its plans) and everyone that manager spawned. With no
manager found, removal still unlinks and says so in `notes` and the log.
MUST: no live worker or reviewer of it (its manager may be live: removal closes it, as closing a
factory closes its manager); no worktree or unlanded branch of it (an older manager's own S-* worktree
passes while that branch holds no commit missing from the target branch); no open ask from its
members; no plan of it in coding or review. No force. Callers: the user, a session outside any
factory, or that factory's own manager; other members are refused. On pass Helm closes the
manager, removes the worktree and merged S-* branch an older one has with the `factory_cleanup` steps, then unlinks
the sequence from `Factory.sequenceIds`. A cleanup step that fails is logged as a warning and
returned in `leftBehind`; the unlink still happens. Cleanup targets each matched manager's recorded
branch, the title slug only when none is recorded, and never the factory's target branch.
Plans and the sequence are kept. Peers and the
phone are denied the tool. Every check, refusal (caller + reasons) and removal step is logged.

**The X on a band (desktop only).** Every band of a listed sequence has an ✕, also one nobody runs and
one that is done. It opens one question (`FactoryRemoveSequenceDialog`, a `ConfirmDialog` that starts on
Cancel, nothing to type) and Remove works whether or not the checks pass. It has no MCP tool, so no agent,
phone or peer can reach it.

```mermaid
sequenceDiagram
    participant U as User
    participant D as Question
    participant S as Factory service
    U->>D: ✕ on the band
    D->>S: factory:remove-sequence-question
    S-->>D: who stops, plans, who keeps running
    U->>D: Remove
    D->>S: factory:remove-sequence + the ids it named
    S->>S: take the spawn lock, look again
    alt someone not named
        S-->>D: the new question, nothing closed
    else
        S->>S: close, plans to coding, unlink, tell the factory manager
        S-->>D: removed
    end
```

- **Who stops** (`sequenceTeam`): its managers, everyone under them and everyone on one of its plans,
  locked ones too (the question says so). Never the factory manager, nor anyone on another sequence's plan,
  even when this manager started them. Attached sessions are the user's own: named, not closed, and
  the plan such a session holds is not reset.
- **What happens**: no memory pass; plans in review go back to coding, those in coding stay there; the
  closed members' asks go with them. Nothing is deleted: every worktree, branch (an older manager's S-* too)
  and uncommitted file stays, and the next spawn for the plan reuses its own. A session that could not be
  closed is shown in the dialog, which then stays open with a Close button.
- **Spawns**: removal holds the factory's spawn lock. A member still starting is waited for and then asked about;
  a spawn that waited behind the removal is refused, because it would put the sequence back.
- The factory manager is told not to start it again.

Managers talk to the human **only through Helm's chat**, never the terminal.
`factory_ask {question, why, options?}` (factory manager or sequence manager) records
the caller's ask on the factory (asking again replaces its own), sets the caller `surfaced` (its own row in the
session list) and posts the question into the caller's chat through the existing
`sendChat` fan-out, which is what shows it in the chat view and notifies the phone.
`factory_settle {answer?}` moves the caller's ask into `settledAsks` (with `settledAt` and the
manager's note of the answer, last 10 kept) and clears `surfaced`; the chat history stays.
The manager normally decides when to fold back, but a **human-sent** prompt reaching the asker after the ask
(typed in its terminal, or a desktop or phone chat reply — the prompts that stamp `lastUserPromptAt`) settles it
too, noted `answered outside factory_ask`: otherwise a manager that acts on a terminal answer without calling
`factory_settle` leaves a stale question on the floor. What Helm delivers itself (inter-LLM envelopes, scheduler
prompts, plan/sequence delivery, initial prompts, hook nudges) never stamps it, so never settles. A factory tool
call is not the signal: a manager may spawn or merge while still waiting on the answer. Asks are a list,
one open ask per manager, so the factory manager and every sequence manager can wait on the
user at once. An ask is dropped when the asker's session is removed, and it moves to the
replacement when a CLI switch replaces the asker. The renderer reads asks only through
`selectPendingBanner` (`renderer/factory/factory-tree.ts`): the oldest ask, plus the count.
A factory saved with the old single `pending` question loads with it as its only ask.

```mermaid
stateDiagram-v2
    [*] --> Open: factory_ask
    Open --> Open: factory_ask again (replaces own)
    Open --> Settled: factory_settle {answer?}
    Open --> Settled: human prompt to the asker after the ask
    Open --> Moved: CLI switch
    Moved --> Open
    Open --> [*]: asker removed
    Settled --> [*]: pushed out after 10
```

### Pause

The user pauses a factory with `factory_set_paused {factoryId, paused}` (MCP; a paired phone
may call it, see [mobile-gate.md](mobile-gate.md)) or
`factorySetPaused` (IPC). While paused, `factory_spawn` and `factory_merge` are refused with a
reason; running workers keep running, so nothing in flight is lost. Resuming clears it. The flag
is stored on the factory (it survives a restart) and is shown as `paused` in status. On resume
the factory manager is sent a notice (`FACTORY_RESUMED_NOTICE`), so a spawn it was refused while
paused does not leave it idle. It is
separate from the quota cap, which Helm decides by itself. Only the user flips it: it is refused
to any session inside a factory (attached ad hoc ones included) and to peers. A phone hears of a flip as a `factories` change notice.

A send the messaging boundary refuses is an error returned to the sender, with the reason, and a
log line; it is never silently dropped.

A replacement session (quick compact, switch CLI) takes the old one's place in the
tree: same parent, branch and `surfaced`, and its children are re-parented to it, or
`factory_merge` would stop answering to the right session.

Factory sessions are ordinary Helm sessions: compaction, `/clear`, `/export`, skills,
memory, todos, ETA, mission, keep-warm, schedules and hook injections all apply. The
role policy blocks file writes outside the worktree, git beyond its allow-list and disallowed
spawns; a test pins that Helm MCP tools pass the hook policy for every role, including a role that
cannot be resolved.

### Closing a factory

One pure rule, `closeReadiness` in `src/session/factory-close.ts`, decides when a factory may be
closed, so `factory_delete` (MCP), `factory:delete` (desktop) and the read-only checklist
(`factory_close_check`, `factory:close-check`, preload `factoryCloseCheck`) can never disagree.
The service gathers the facts (sessions, plans, git); the rule only judges them.

MUST (any failure refuses the close, with every failing reason):
`liveMembers` (no live member but the factory manager), `unmergedWork` (no factory worktree left
and no member branch with commits missing from `targetBranch`; a git error or timeout fails this
check closed), `openAsks`, `activePlans` (no factory plan in coding or review), `failedPushes`
(no merge whose push awaits a retry). WARN, never blocking: `queuedPlans` (never started),
`notPaused`.

The factory's plans are the plans of its sequences; its branches are its live members' branches
plus any local branch named after one of those plans (`P-<n>-...`). Passing `sequenceId` narrows
the facts to one sequence (its plans, members, branches and their asks), for removing a single
sequence later.

`factory_delete` re-runs the check right before it acts; there is no force flag. Only the user
or a session outside every factory may close one: any member, its own manager included, is
refused. A close hard-closes the factory manager, then deletes the record; plans, sequences, the
repository and its branches are kept. Every check result (with its failing ids), every refusal
(caller and reasons) and every close is logged.

**Desktop dialog.** Settings on the factory board shows a "Close factory…" button, kept apart
from Pause and Save so a pad press cannot reach it by accident. It opens `FactoryCloseDialog`:
each MUST check as ✓ or ✗ with its reason, warnings in a note (they never disable Close), what is
removed and what is kept, and a field to type the factory name. Close is enabled only while a
settled check passes every MUST item and the typed name matches exactly (case-sensitive, trimmed
at the ends; `renderer/factory/close-dialog.ts`). The dialog checks on open and again, debounced
500 ms and latest-wins, whenever the factory or the session list changes; while a check is in
flight it shows "Checking…" and Close stays disabled. A refusal from `factory:delete` is shown
inline and triggers a fresh check. Pad: focus starts on Cancel, the D-pad moves between the name
field, Cancel and Close (skipped while disabled), A activates, B closes. The renderer logs the
open, each check result, the close attempt and its outcome under `[FactoryClose]`.

**Force close (desktop only).** The same dialog has a "Force close" button
that ignores every check and the typed name (`factory:force-close`, preload `factoryForceClose`;
deliberately not an MCP tool, so no agent can reach it). It hard-closes every member — workers,
sequence managers, the factory manager, locked ones too — with no memory pass, puts every factory
plan in coding or review back to coding, drops the record, and logs it as a warning. With
"Discard worktrees & branches" ticked it force-removes the factory's worktrees and deletes their
branches (best effort; what stays is reported). Unticked, they are kept and `createWorktree`
reuses them: the next spawn for the same plan picks up the branch already checked out at its
path, or checks out a kept branch with no worktree there again (`factoryBaseSha` is then its
merge-base with the parent's branch). A branch checked out anywhere else is still refused.

## A session knows its role

The role reaches the session through the existing hook injection path
(`ContextInjector`), not the spawn prompt, so it is repeated whenever the context is
reset:

- **SessionStart** (which fires again after a compaction or `/clear`): the shared
  autonomy paragraph, the role's `brief`, then a generated block: role, factory, parent session, own branch and
  worktree, plan (worker) or sequence (sequence manager), the factory's target branch,
  who it may message, and how to finish (a worker commits then tells its parent it is
  done; managers use `factory_merge`, `factory_ask`, `factory_settle`).
- **UserPromptSubmit**: one line, like the mission reminder:
  `[HELM_ROLE] worker · P-1870 · parent SM tabs · branch P-1870-tab-focus`.
- **Skills**: a role's `skills[]` are listed to activate with `skill_activate`, on top of
  the skills Helm offers every session anyway.

The block is reserved space in the hook payload (like a manifesto), so neither the
per-source nor the total cap cuts it.

**Autonomy paragraph.** Every factory role gets the same paragraph ahead of its brief
(`FACTORY_AUTONOMY` in `role-context.ts`), so an edited or older saved brief has it too:
the session runs unattended; a parent's message carries the user's authority and its
approval *is* the confirmation; never wait at your own prompt (the factory manager uses
`factory_ask`; a sequence manager takes orders from its factory manager, and from the user
when the user writes to it directly, asks its factory manager first and uses `factory_ask`
only for a decision the FM cannot make; workers and reviewers take their instructions from
their sequence manager and ask it, never the user; all then keep on with unblocked work); personal interactive habits from CLAUDE.md files ("halt for confirmation") do not
apply inside the factory, the repo's coding rules do. Why: factory sessions inherit the
user's personal CLAUDE.md and prompt hooks, and in UAT a "plan first and halt" rule made a factory
manager ask at its own prompt and a sequence manager refuse its FM's relayed approval,
stalling the factory.

**Plan mode per role** (user's choice). An interactive session plans and waits for the user, as
the user's own prompts say. A worker plans too, but sends the plan to its sequence manager and
waits for that SM's go, which arrives as a message; after the go it works through. Sequence
managers and factory managers do not stop for plan approval.

**Every worker is reviewed** (user's choice). The worker reports completion to its sequence
manager or the factory manager running the sequence. The plan stays in Coding until the manager
successfully spawns a reviewer with `reviewOf`. The reviewer works in the worker's worktree
and calls `factory_review` once. Helm sends the verdict to the manager. A failure requires
problems or fix instructions and returns the plan to Coding. The manager relays the fixes and
starts a fresh reviewer after corrections. A pass keeps the plan in Review through sync and
landing. Close the reviewer after its verdict. If it exits silently, start a fresh reviewer.

At GO, the manager and worker agree which checks are required and who owns each.
The worker records the revision, inputs, commands, results and gaps in the plan notebook.
Reviewers inspect the diff and evidence independently. A change of manager or reviewer
does not invalidate passing evidence. After sync, run checks affected by changes to code,
inputs or environment. Keep mandatory gates, independent checks and scheduled UAT.
Before adding a check, identify the risk and how the result could change the decision.
For changes spanning sequences, coordinate one joint check of the shared interface.
Calling an investigator is optional. Investigators may answer from code and logs,
report uncertainty or run a focused test at their discretion.
These are instructions for agents. Helm does not automatically determine test coverage.

Factory statistics count explicit failures per completed plan with a verdict. First pass uses
the first recorded verdict. Older plans without verdicts and silent reviews remain unscored.
Turn ends, edits, blocks and syncs do not count as failures.
In the first UAT the brief said "when it needs one" and no reviewer ever ran.

**Role-aware Helm prompts.** Helm's own reminders, such as the todos prompt, the stop
nudges and the message rules, are worded for a human watching. Factory roles get a factory
wording instead, and the user's personal session instructions give way to
`sessionInstructionsFactory`. From the CLI type's `initialPrompt`, factory roles get only
the mechanical items. The decider, `escalationOf`, and the templates are described in
[cli-hooks.md](cli-hooks.md#context-pressure-alerts-and-editable-injections).

Ad hoc sessions, including ones attached to a factory, get none of this. The default
briefs are short and imperative and live in the shipped `roles.yaml`; the spawn prompt
carries only the task. Because the role comes through hooks, a factory role is meant for
a CLI whose hooks are installed.

## Chain of command and hooks

**Helm commits for workers.** A linked worktree's git metadata lives in the main checkout's `.git`, which the hook policy denies writing, so a worker cannot `git commit` itself. It calls `factory_commit {message}` instead: Helm runs `git add -A` and `git commit` in the caller's own worktree (refused off its branch, outside its worktree, or with nothing to commit). It also concludes a `factory_sync` that stopped on conflicts. Codex roles get no `--add-dir`, which keeps `codex resume <id>` working: it refuses `--add-dir` outright.

- The org is **FM -> SM -> worker/reviewer**. The factory manager may start only sequence
  managers; only a sequence manager starts workers and reviewers (and not another SM).
- **Idle sequence managers are asked to close, never killed.** An SM with no live worker or
  reviewer it spawned for an hour (checked every 5 minutes; measured from when it last had one, not
  its prompt or output clock, which Helm's own worker check and keep-warm pings move) may be holding
  a CLI for nothing, or may be running a background task Helm cannot see. Helm messages it: if
  nothing of its own is running and its sequence has no work to start, it tells its factory manager
  and closes its own session; otherwise it ignores the ask and is asked again an hour later
  (`factory-idle-sm.ts`). The FM respawns one with `factory_spawn` when the sequence has work again.
- **Helpers close by themselves** (`factory-helper-close.ts`). A factory manager starts a helper with
  `factory_spawn` (`roleId: helper`, `stallReason`, `prompt`): an ad hoc session in the project
  checkout that uses a worker slot until it is closed. Helm closes it 5 quiet minutes after it
  reported to its manager (`session_send_text` to `reportsTo`), or just before its prompt cache
  lapses when it never reported. After a report only the 5 quiet minutes count, so its manager has time
  to answer. A new prompt withdraws the report (`helperReport`, persisted): that work needs its own
  report. A prompt or a second report that fails to arrive leaves the earlier report in place.
  A restored helper is quiet at the earliest 5 minutes after Helm started. Its resume turns the dot
  green with no turn running, so until a prompt, a tool call or a new report shows work (`resumedIdle`,
  runtime only) neither the dot nor its terminal's output holds a reported helper open: it closes
  5 minutes after the resume.
  Typing into a helper takes it over (`reportsTo` is cleared) and ends the 5-minute rule. What the
  terminal sends by itself, such as a focus report when it is clicked, does not (`isTerminalReport`).
  - Never closed by Helm: a helper that is active, frozen or locked, shows a busy hint or an open
    choice on its screen, has text in its composer, has a waiting to-do, or asked its manager
    something (`expectsResponse`) and got no answer yet.
  - Unsaved work: `git status` of the checkout is recorded at spawn (`helperCheckout`). While it lists
    anything that was not there, the helper stays, and its manager is told which files: once per report,
    or once for a helper that never reported. A manager that could not be told is told later. The
    checkout is shared, so somebody else's edits hold it too; more edits to a file that was already
    changed at spawn, and new files in a folder that was already untracked, are not seen.
    No record, or a failing git, also keeps it.
  - AutoFreezer skips helpers: a frozen one would stay open for good.
  - The helper's own factory manager may close it with `session_close` at any time, unless it is
    frozen or locked.
- **Enforcement is a level, not a gate.** Hooks are a restricted role's only limit, so the level
  is derived from them alone, never from the CLI's name (`role-enforcement.ts`): do its hooks exist
  (a provider resolves for the type) and are they installed in its config home? A role with
  write `any` is always `full`.

  | level | when | meaning |
  |---|---|---|
  | `full` | hooks installed | the write, path and git rules run on every tool call |
  | `none` | otherwise | the role is advice only |

  A role on a `none` CLI **still starts**: `factory_spawn` and `session_create` record
  `roleEnforcement: 'none'` on the session (persisted; absent = fully enforced or ad hoc; an old
  row may still read `'partial'`), log a warning, and return it as `roleWarning` in the tool
  result only. It is not posted to any chat, and the FM/SM briefs say not to relay it: it reached
  the user's phone as noise they cannot act on. It is recomputed when a clone or CLI switch moves
  the session to another CLI. The refusals that are not about CLI capability stay: the chain of
  command, the messaging seal and an unknown role. The UI reads the level from
  `factory:enforcement` (IPC, `factoryEnforcement()` in preload):
  `{ [cliTypeId]: { name, roles: { [roleId]: { level, reason } } } }`,
  one line of reason per cell, and from `MemberNode.roleEnforcement` in `factory:status` /
  `factory_status` for the member row and the factory pane.

## Profiles

Factory mode follows Helm's user profiles; each profile is a wall of its own.

- **Already per profile (verified, with tests):** `factories.yaml`, `roles.yaml` and the session
  table live in the profile's config dir and its own `ProfileRuntime` (`FactoryManager`,
  `RoleManager`); a factory cannot be created on another profile's project. Every MCP tool call is
  served by the caller's profile (`ProfileMcpRouter`: a session goes to its owner, a phone to the
  profile its device is bound to), so `factory_list/get/update/delete/attach/spawn/merge/cleanup`
  and `role_*` only ever see that profile. The factory IPC handlers use the active-profile view, so
  they and their `factory:changed` subscriptions follow the desktop's active profile. `factory_ask`
  posts into the asker's chat by session id, and `MobileChatBridge` fans a message only to the
  phones bound to that session's profile. There is no phone push of factory state: phones read
  `factory_status` over MCP.
- **Changed:** the messaging seal includes the profile (`canDeliver`): a send to a session that
  names another profile is refused for everyone, an ad hoc session and the voice operator included,
  and "the user is always allowed" means a user in the same profile. The desktop re-pushes
  `factory:changed` when the active profile switches (`ActiveProfileRuntimeView.onSelect`), so an
  open pane shows the new profile's tree.

## One gate in front of every tool

`factory-tool-gate.ts` runs in front of the dispatcher for any calling session (never the user,
a phone or the shared bearer):

- the seal is **default-covering**: any tool with a `sessionId` argument (and the few that take a
  session by `name`) meets the messaging seal and the profile wall for that session, unless it is
  on a short exempt list (`session_info`, `factory_attach`, which has its own refusal); a tool added
  later is sealed without anyone remembering to. For a role holder `session_mission_set` and
  `session_plan_claim` are own-session only (Helm sets a member's mission and plan itself, when it
  spawns it);
- a role holder other than the factory manager (full access, the user's call) is refused `mobile_*`, `helm_restart`, project and skill administration, `peer_*`,
  `recycle_bin_restore`, and
  removing other people's schedules, rules and groups;
- a role holder's (again not the factory manager's) tools that read a file by `filePath` (artifacts, chat attachments, plan, memory
  and task attachments) or write one (`session_export`'s `path`) accept only paths inside its own
  worktree, outside `.git`: `artifact_create` is otherwise a way to read any file, Helm's config
  included;
- `role_set` and `factory_update` are refused to any session that belongs to a factory,
  an attached ad hoc one included. The sole exception lets the factory manager use
  `factory_update` with just its own `factoryId` and `maxWorkers`. Lowering the cap leaves
  existing workers running and blocks new workers until the count falls below the cap.

A value that lands in a key sequence is text, never keys: `fillTemplate` doubles the braces of a
value for the sequence fields (export path, compact instruction), action templates are delivered
as authored sequences, and a clear context and every handover paste are delivered literally, so
`{Enter}` or `{Ctrl+C}` in them is typed, not pressed.

## Creating sessions

`session_create` makes ordinary sessions. With `roleId` or `factoryId` it is refused to any
session (the message points at `factory_spawn`); only the user (desktop, phone, no caller session)
starts a factory manager that way. A factory role calling plain `session_create` is refused too:
members are created through `factory_spawn`, which brings the worktree, the parent link and the
chain of command. The exception is a **shell**: the built-in `shell`, or a CLI type the user mapped
explicitly to no provider ("Not mapped"), not an API or ComfyUI tool (`isShellCliType` in
`hooks/hook-providers.ts`; never inferred from a missing provider, so an unmapped LLM CLI is not one)
is a tool, not a member, so any factory member may `session_create` one. It gets no parent and is
not hidden: it would otherwise block its creator's merge and idle check, out of the user's sight. `session_clone` and `session_switch_cli` copy a role and its place onto a new
process, so on a factory member, or by one, they are for the user only.

## Known limits

- **Hooks only**: no OS sandbox and no permissions file sit behind the hook policy, so whatever
  the hooks cannot see is not stopped.
- **Accepted residuals of the shell check** (the user chose no OS-level isolation, so these are
  documented, not closed). The check reads a command line against lists; whatever is not on a list,
  and whatever a program does after it starts, is out of reach:
  - launchers and wrappers that are not on the lists: `busybox`, `flock`, `stdbuf`-like tools beyond
    the transparent ones, `mshta`, `cscript`, `wscript`, `rundll32`, `Start-ThreadJob`,
    `Register-ScheduledTask`;
  - an AI CLI started inside a cmdlet or script block (`ForEach-Object { claude -p x }`,
    `Measure-Command { claude }`);
  - egress outside the lists: `npx npm publish`, `cargo publish`, `docker push`, `twine upload`,
    `curl -X POST`, `rsync`, any program that talks to the network;
  - renamed binaries and script files (`./g.exe push`, `node node_modules/.bin/claude`, a copied
    `git`), and what any script, Makefile or package script runs;
  - **filesystem moves**: `rm -r ../x`, a junction or symlink made by a shell command and similar
    are not parsed. The write limit of a role rests on the file-tool policy, not on reading shell
    commands.
- **Script residual**: a script FILE the role is allowed to run (`bash build.sh`, `node tool.js`,
  `python -m pytest`, `npm test`, a Makefile) can do anything its author wrote, git and agents
  included. The fail-closed reading covers the command line, not the program. Likewise a
  redirect (`> file`) is not parsed, and the shell treats the word `git` anywhere in a command as
  git (`echo git push` is refused).
- **Helm's session-token key** (the HMAC key that signs the MCP session tokens) lives with Helm's
  configuration, not only in memory. Any role can read it with a shell or a script. Keeping the key in memory only is out of scope here; this is a known limit.
- The shell and git checks are best-effort: they read the command line, not what an interpreter,
  a script, a build tool or a package script does with it.

## MCP surface so far

`role_list`, `role_get`, `role_set` (local only: hard-denied to Fleet peers and
phones, and to any session that belongs to a factory, since a role is the confinement; it also
takes `mcpAllow`, the foreign MCP tools the role may call). `factory_create`, `factory_list`,
`factory_get`, `factory_update`, `factory_delete`, `factory_close_check`, `factory_set_paused` (the mutators are local only too, except that a paired phone may pause and resume:
a factory decides what Helm pushes). `factory_spawn`, `factory_merge`, `factory_cleanup`,
`factory_attach`, `factory_ask`, `factory_settle`, `factory_huddle_request`, `factory_huddle_decline`, `factory_investigate`, `factory_investigate_answer`, `factory_park`, `factory_cancel`, `factory_add_sequence` are hard-denied to peers and phones too.
`session_create` accepts `roleId` and `factoryId` only from the user (see "Creating sessions");
a `worktree` role must be spawned by `factory_spawn` (it needs its own worktree), not into the
shared checkout.
