# CLI Hooks

**Status: G1 (transport + installer), G2 (PreToolUse deny policy), G3 (reported truth: activity, stalls, plan progress, PreCompact snapshot), G4 (context injection, nudges, hint-only suggester, dual-path rules delivery), G5 (ranking signals), G9 (reminder delivery) and context-pressure alerts with editable hook injections shipped. G8 (loop driving, below) shipped after being deliberately dropped from G4 — revived only once its exit condition became a fact Helm already records.**

Helm installs lifecycle hooks into each CLI's own user-level config, once per
CLI, system-wide. When a hooked event fires inside a Helm-spawned session, the
event reaches Helm over one shared transport, is correlated to the session,
normalised to one shape, logged, and offered to subscribers. G1 proved the
wire; G2 added the first decision on it — PreToolUse denies (below).

## Transport — one shim, `type: "command"`

Codex supports only `command` and `mcp_tool` handlers (its `prompt` and
`agent` handlers are "parsed but skipped"); there is **no http handler**.
`command` is the only handler type all three CLIs support, so it is the only
one built. One transport, one code path, one shim — do not add an http path
for Claude/Copilot.

The shim is `src/config/hooks/helm-hook-shim.py`, seeded to
`<appData>/Helm/config/hooks/helm-hook-shim.py` by the normal config seeding.
Stdlib `urllib` only, no pip, ever. It:

1. reads the hook JSON from stdin
2. POSTs it to Helm's `POST /hooks` endpoint with the session bearer token
3. prints Helm's reply on stdout — the CLI reads its decision from there
4. on ANY failure (no session id, Helm down, refused, timeout, malformed
   stdin) prints nothing and **exits 0**

**Native shim.** Hooks fire twice per tool call, and Python's start-up plus
imports cost ~150 ms each time. `npm run build` therefore also compiles
`tools/hook-shim` (Go, same forward, same fail-open rules) to
`src/config/hooks/helm-hook.exe`, which seeds alongside the Python shim. When
that exe exists the installer writes `"<exe>" <cli> <EventName>` with no
interpreter (~5 ms per hook); without Go the build skips it and hooks stay on
Python. The status line always runs the Python shim. Entries running either
file are recognised as Helm's, so a reinstall swaps them in place.

Exit 2 is the trap: for command hooks, **exit code 2 DENIES** on supported
events. The shim catches everything so it can never exit 2 by accident.
Fail-open matches Claude's and Copilot's own timeout behaviour — a hook must
never be able to brick a session.

If `HELM_SESSION_ID` is absent the shim does nothing at all: user-level hook
config is machine-wide and fires for CLI sessions Helm did not spawn.

## Claude context usage — status line, not a hook

When the user's Claude settings already define a `statusLine.command`, Helm's
installer wraps that command with the same shim. Claude's statusline JSON goes
to the original command unchanged; Helm appends a compact `CTX 42% 84k/200k`
badge and posts only the Claude session id and `context_window` data to the
session-authenticated `POST /context-usage` endpoint. This is separate from
Claude lifecycle hooks. The per-session token and `HELM_SESSION_ID` keep
standalone Claude sessions silent. Remove restores the saved command and its
other `statusLine` settings remain untouched.

Helm does not create a status line when none is configured. The manual hook
snippet also does not install the statusline wrapper; use Install/Update for
that integration.

## Flow

```mermaid
sequenceDiagram
    participant CLI as CLI (Claude/Codex/Copilot)
    participant Shim as helm-hook-shim.py
    participant Srv as localhost server :47373
    participant Rec as HookReceiver
    participant Log as Winston log

    CLI->>Shim: hook event JSON on stdin<br/>(inherits HELM_* env from PTY)
    Shim->>Srv: POST /hooks {cli, event, payload}<br/>Bearer session token
    Srv->>Srv: parseSessionAuthToken -> sessionId
    Srv->>Rec: receive(body, sessionId)
    Rec->>Rec: normalise to HookEvent
    Rec->>Log: [Hook] cli event session=… tool=… cwd=…
    Rec-->>Srv: 200 {} (no-op decision)
    Srv-->>Shim: 200 {}
    Shim-->>CLI: prints {} on stdout
```

Correlation needs no new plumbing: every spawned PTY already receives
`HELM_SESSION_ID`, `HELM_SESSION_NAME`, `HELM_MCP_TOKEN` and `HELM_MCP_URL`;
G1 adds `HELM_HOOK_URL` (`http://127.0.0.1:<mcpPort>/hooks`) beside them
(`resolveConfiguredSpawnEnv`).

`POST /hooks` accepts **session tokens only** — the shared bearer that grants
anonymous MCP read access is rejected with 401, because a hook belongs to
exactly one spawned session.

## The event name comes from the config, not the payload

The installed command is `<python> <shim> <cli> <EventName>` — Helm wrote the
event name into the hook's arguments at install time, so the shim forwards it
explicitly. This sidesteps each CLI's payload-naming whims entirely (Copilot's
camelCase payloads don't carry the name the way Claude's do).

The normaliser (`src/session/hooks/hook-normaliser.ts`) maps per-CLI field
names (`session_id`/`sessionId`, `tool_name`/`toolName`, …) into one
`HookEvent`, and aliases Copilot's native camelCase event names onto the
canonical PascalCase common-core set (`agentStop` → `Stop`,
`userPromptSubmitted` → `UserPromptSubmit` and
`userPromptTransformed` → `UserPromptTransformed`, …). Events outside the
known lifecycle set are logged and ignored.

### Thread id capture

Every event's `session_id`/`sessionId` is the CLI's **own** session/thread id.
`HookTracker` stores it on `SessionInfo.cliThreadId`. It writes only when the
id changes, so the newest id wins (codex `/new` and `/clear` start a new thread).
The field is persisted and carried through the recycle bin. On resume,
`{cliThreadId}` in `resumeCommand` resolves to it.

This exists because codex's name-based resume (`codex resume helm-<name>`)
refuses once history spans several pages ("Cannot verify a unique session
label"). Resuming by UUID is always unambiguous. There is deliberately no
fallback: a session that never reported an id fails its resume visibly.

```mermaid
graph LR
  E[codex hook event<br/>session_id] --> N[normaliser<br/>cliSessionId]
  N --> T[HookTracker<br/>updateSession cliThreadId]
  T --> P[sessions.yaml /<br/>recycle-bin entry]
  P --> R["resume: codex resume {cliThreadId}"]
```

## Enforcement (G2) — PreToolUse denies

Rules arrive as prompt text today ("don't use AskUserQuestion on mobile") —
an agent can ignore them. The `PreToolUse` hook makes them physical: a deny
cancels the tool call in all three CLIs, and the **deny reason is fed back to
the model**, so it redirects rather than merely fails. A reason that names the
Helm alternative ("use `chat_send`") IS the feature.

```mermaid
flowchart LR
    H[PreToolUse HookEvent] --> P["decideHookPolicy<br/>(event, session, rules)<br/>PURE"]
    P -->|allow| R1["200 {}"]
    P -->|deny + reason| E["encodeDenyResponse(cli, reason)"]
    E --> R2[200 deny body]
```

- **Policy** — `src/session/hooks/hook-policy.ts`. Pure function of
  `(HookEvent, SessionInfo, rules) -> Decision`; no I/O, so it tests with real
  objects. The receiver owns all I/O (live `getSession` and config rule
  lookups) and wraps the call in the fail-open catch.
- **Rules** — per CLI type in `cli-types.yaml` under `hooks.denyRules`
  (`ConfigLoader.getHookDenyRules(provider)`). Shipped defaults:
  1. `AskUserQuestion` while `interactionChannel === 'remote'` (a paired phone
     or remote chat — mobile-bridge affinity feeds this) → use `chat_send`
  2. native `Artifact` tool → use `session_artifact_create`
  3. command guardrail: shell tool command text containing `rm` with combined
     `-r` and `-f` flags in either order. This is a coarse text match: it can
     also block quoted mentions or echoed examples, even when the command does
     not execute a deletion. The denial reason explains this and directs the
     user to run the intended deletion at the terminal. The same shipped rule
     is configured for Claude, Codex, and Copilot; the shared hook receiver
     applies each provider's rules and encodes the denial in that CLI's format.
     `git push` is
     deliberately NOT in the shipped defaults — Helm's own release workflow
     (`sendDeploy.py`) pushes from inside a Helm session; a push guard is a
     one-line user rule, not a default.

  `outsideSessionDir` is SUPPORTED but likewise not shipped on by default. A
  session legitimately reaches outside its cwd — its own draft lives in the
  per-user temp dir, and cross-repo work is normal — so denying every such write
  blocked ordinary working behaviour, not just the mistakes it was aimed at. The
  rule remains available for anyone who wants it; it is a user choice, not a
  default. Same reasoning as `git push`.
- **Built-in operator deny** — not yaml. A session whose `role` is `operator`
  is denied every read, shell and edit tool of the three CLIs (`OPERATOR_DENY`
  in `hook-policy.ts`). The reason says to delegate with `session_create` or
  `session_send_text`. Glob, web search and web fetch stay allowed. Why built in:
  the operator's prompt already forbade it and the model still read code, and
  a yaml rule could be edited away.
- **Rule shape** — `tools` (case-insensitive match) plus any of `onlyWhenAway`,
  `commandPattern` (regex over the shell command; uncompilable = never
  matches), `outsideSessionDir`, and the required `reason`. First matching
  rule wins.
- **Deny encoding** (`encodeDenyResponse`): Claude
  `hookSpecificOutput.permissionDecision:"deny"` + reason; Copilot flat
  `permissionDecision` + reason; Codex `{decision:"block", reason}`.

**Fail open, everywhere.** Unknown tools, unknown events, absent rules,
malformed rule objects, and ANY internal error allow. A crashed or confused
policy must never brick a session — matching the CLIs' own timeout
behaviour. (Seeding note: like all `cli-types.yaml` defaults, `denyRules`
reach fresh installs only; existing files are never overwritten, and no
rules configured simply denies nothing.)

## Reported truth (G3) — the HookTracker

Four things Helm previously inferred from timing — dots, stalls, handover
timing, plan progress — are REPORTED as fact when hooks are installed. One
subscriber consumes the receiver's `hook` stream and pushes each fact through
the channel that already owns it. It is a **second producer, not a new
channel**: a session without hooks never produces hook events, so for it
nothing here runs and StateDetector's timing remains the producer of record.

```mermaid
flowchart LR
    R[HookEvent] --> T{HookTracker}
    T -->|SessionStart / UserPromptSubmit / Pre+PostToolUse / PreCompact| W["lastPromptAt + StateDetector<br/>markHookActivity"]
    T -->|Stop / StopFailure| E["StateDetector<br/>markHookTurnEnded"]
    W --> A[activity-change events<br/>→ dots, flash timers, phone alerts]
    E --> A
    T -->|StopFailure| S["updateSession<br/>hookStall {at, reason} — DURABLE"]
    T -->|Stop / StopFailure| F[flash-attention]
    T -->|PostToolUse edit| P["PlanManager<br/>claim → coding"]
    T -->|Stop under claim| P2["PlanManager<br/>coding → review"]
    T -->|Stop| M["onTurnEnded<br/>auto memory's judge pass"]
    T -->|PreCompact| C["snapshot artifact<br/>+ deliverFromPreCompact"]
```

- **Activity** — every hook that restarts the cache clock (`touchCache`)
  also greens the dot (`markHookActivity`); Stop and StopFailure turn it blue
  at once (`markHookTurnEnded`) without touching the clock. They emit the same
  `activity-change` events PTY timing does, so dots, question flow and phone
  alerts are updated. A hooked session ignores PTY input and output for the
  dot; with no hook for 10 min (an Esc interrupt sends no Stop) it goes blue on
  its own, so nothing can stick it green. See
  [terminal-architecture.md](terminal-architecture.md#activity-dots).
- **Stalls** — Claude-only `StopFailure` (Claude registers it in
  `hooks.events`; Codex and Copilot have no equivalent event) is the turn
  died on an API error — the usage-limit stall reported as fact instead of
  guessed from silence. It is stored on the session as a durable
  `hookStall {at, reason}` record (serializeSession allow-list, invariant 6)
  and NOT treated as a normal finish: no plan settle, no auto-memory judge
  pass. The turn is over, though, so the dot goes blue as on Stop. Any later life sign (prompt, tool use,
  next turn, SessionStart) clears it; a re-report of the same stall neither
  re-persists nor re-flashes. Flash-attention fires on Stop and StopFailure
  — turn finished and turn died are both "look at me".
- **Plan progress** — an edit-family tool call (`Edit`, `Write`,
  `MultiEdit`, `NotebookEdit`, `apply_patch`, `edit_file`, …) under a
  claimed item moves it `ready → coding`; `Stop` under a `coding` claim
  moves it to `review`. `claimedItemFor` sees a claim whatever its status
  (`claimedPlanFor` — active work only — cannot see the `ready` claim the
  first edit exists to promote). `blocked` stays sacred: only a human or an
  MCP call unblocks.
- **Auto memory** — `Stop` also reports the turn end to auto memory, after
  the event's transcript path is on the session. The judge pass reads the
  turn back from that transcript after the hook has been answered, so the
  hook reply does not wait for the judge. See
  [auto-memory.md](auto-memory.md#cli-sessions).
- **PreCompact** — Helm composes a **Compaction snapshot** artifact itself
  (below).

**Invariant-8 refinement, written down.** Invariant 8 says dots reflect
activity, not pipeline state. Hooks make dots reflect **reported** activity —
an agent that said "done" is not a silent terminal, and a tool call that
started is not a spinner tick. That is a deliberate refinement of the
invariant, not a violation: the colours stay centralised in
`renderer/state-colors.ts`, and the timing producer is never disabled as the
fallback.

### PreCompact — Helm composes the save

The obvious design — "ask the agent to write its state into an artifact" —
is broken by construction: PreCompact fires because the context is FULL, the
one moment the agent has no room to help. So Helm composes the snapshot
itself, entirely from data it already holds: the claimed plan and its state,
tools run and files touched (accumulated from PostToolUse), turn count and
session age, any pending handover note, and the PreCompact
`trigger` (`auto` = context filled, `manual` = `/compact`).

- The **transcript is inlined stripped and attached raw.** The body ends
  with a `## Transcript` section: the JSONL parsed by the same
  `stripTranscript` Quick Compact uses (tool noise reduced to one-liners, role
  headings demoted to `###`), uncapped. The raw `transcript.jsonl` stays
  attached as the lossless copy. Missing (`Copilot` sends none) → both say
  so; over the 100MB attachment cap → inlined without the attachment, and the
  drop is logged — never a truncated attachment, never a silently missing one.
- **Async and streamed — never on the main thread.** The transcript can be hundreds
  of MB, and the snapshot used to read it whole, copy it, strip it and persist the
  store twice, synchronously (1–8 s gaps per compaction, growing with worker count).
  Now everything Helm holds (facts, claimed plan, pending handover note, the
  transcript's size) is captured synchronously at the hook, so the snapshot describes
  *that moment*; then the log is read once, in chunks, up to the size it had at the
  hook (a compaction appends its own boundary record, which must not leak into a
  "before compaction" copy). Each chunk is copied to the attachment (`.part` file,
  renamed on commit) and fed to the strip, which parses and strips in few-ms slices
  that yield to the event loop. Output is identical to the old pipeline
  (`tests/session/hooks/hook-tracker.test.ts` pins that). Snapshots run one at a
  time, in request order, so N workers compacting together hold one parsed
  transcript, not N. `create` + `pruneKind` are write-behind in the artifact store, so
  they cost one coalesced write. If the session closes while the log streams, nothing
  is created and the copy is removed. On quit the cleanup gives a snapshot still streaming up to 2 s to land (and then flushes the artifact store) before anything is disposed.
- The artifact's kind is **`compact`** — markdown underneath (renders,
  downloads as `.md`), its own kind so desktop and phone badge it COMPACT.
  Only Helm mints it; `artifact_create` still accepts markdown/html only.
- **Artifacts are ephemeral** — they die with the session. That is the
  accepted trade: surviving a compaction happens within the same session, so
  the artifact is alive exactly when it is needed. A durable copy was
  explicitly declined.
- **Only the newest three are kept** per session (`MAX_COMPACT_SNAPSHOTS`).
  Each new snapshot prunes the older ones through `ArtifactManager.pruneKind`,
  so their raw transcript attachments go too. A long-lived session would
  otherwise pile up one snapshot, plus a transcript of up to 100MB, per
  compaction.
- **Handover delivery**: if a handover note was armed (via `session_compact`),
  PreCompact delivers it immediately, ignoring the 15s lull floor. The
  pending entry is removed before delivery, so the fallback lull heuristic's
  later edge finds nothing — **no double delivery by construction**. The
  heuristic stays armed only for sessions without hooks.
- **Deliberately not built**: asking the agent early at "≈60% fill". No CLI
  reports context fill, so any threshold is a guess that would inject a
  prompt mid-work; the PreCompact composition covers the requirement without
  agent capacity. Revisit only with evidence that the summary alone loses
  something.
- **Native compaction stays in control.** Codex can stop it with
  `continue:false`; Claude can block it with `decision:"block"` or exit code
  2; Copilot's `preCompact` is notification-only. Helm never returns those
  stop decisions and never replaces the current transcript from inside this
  hook. The alerts below offer Helm's quick compact as an explicit tool choice.

## Injection (G4) — the ContextInjector

PreToolUse denies are one half of steering; the other half is giving the agent
context it would otherwise not have. `ContextInjector`
(`src/session/hooks/context-injector.ts`) handles prompt/session context,
pressure alerts and stop nudges, and can add an alert alongside a PreToolUse
decision. Each context source is independently optional — and **null** (send
nothing) is the common case by design:

- **SessionStart** also marks the CLI ready for its first instruction: until it fires (or the
  60-second startup window ends) text deliveries to a hooked session are held, so a first prompt
  never lands under a folder-trust dialog that has not painted yet. See
  [software-factory.md](software-factory.md#folder-trust-for-new-worktrees).
- **SessionStart** — the **Session instructions** injection (standing rules
  for every hooked session; default `Call session_info…`), then the session's claimed plan, its
  mission, and any pending handover note, out-of-band at startup and again after compaction or clear.
  Session instructions replace the per-CLI `initialPrompt` for hooked CLIs: one editable place instead
  of a copy per CLI type, and no text typed into the PTY 2s after spawn. Hookless CLI types (local
  models, cmd) still rely on `initialPrompt`, which stays available per CLI. A factory role gets only the mechanical `initialPrompt` items: slash commands and bare key or wait tokens. Free text is *interactive only* by default and skipped. The **Interactive only** toggle on each item row overrides that guess and is stored as `interactiveOnly` only when it differs from it (`initial-prompt-audience.ts`). The **+ Helm session init** item is marked for all roles. `renameCommand` is always sent. Nothing is preloaded
  wholesale; each source is capped at 800 chars, the whole payload at 2500,
  and whole parts are dropped from the end before anything is cut mid-line.
- **UserPromptSubmit** — for a prompt carrying a `[HELM_MSG]` envelope, the
  inter-session or remote chat rules as additionalContext
  instead of prepended prompt text (dual-path, below); the hint-only
  suggester pointer; conditional one-shot nudges (one
  startable plan); and on EVERY prompt the `[HELM_MISSION]` line (current
  mission, or a request to set one — see [mission-statement.md](mission-statement.md)).
  Claude and Codex receive this output. Copilot drops
  `userPromptSubmitted` output, so per-prompt additions use its separate
  `userPromptTransformed` event; standing channel rules remain prepended.
- **PostToolUse** — no hint. Tool-result queries were mostly JSON keys,
  ids and output noise, so their pointers were almost never fetched.
- **SubagentStart** — memory recall for a subagent, on all three CLIs. The
  event carries no task text, so the parent's `PreToolUse` for its spawn tool
  queues the task (FIFO, capped at 8) and the next `SubagentStart` scores the
  suggester against it. Only the pointer is injected: the parent writes the
  subagent's task, so mission, todos and context alerts — all parent-scoped —
  are withheld.

  | CLI | Spawn tool | Task text |
  |-----|-----------|-----------|
  | Claude | `Agent` (`Task` pre-rename) | `prompt` |
  | Codex | `spawn_agent` | undocumented — first of `prompt`, `message`, `task`, `instructions`, `description` |
  | Copilot | `task` (`toolArgs`, may be a JSON string) | same fallback list |

  Codex and Copilot document the event and its `additionalContext` reply but
  not the spawn tool's argument names, hence the ordered fallback. Copilot's
  `subagentStart` reports `agentName` (read as the agent type). Codex skips a
  new hook until it is trusted with `/hooks`.

  ```mermaid
  sequenceDiagram
      participant P as Parent CLI
      participant H as ContextInjector
      participant S as Subagent
      P->>H: PreToolUse(Agent, prompt)
      H-->>H: queue prompt
      P->>S: spawn
      S->>H: SubagentStart
      H->>H: suggest(prompt)
      H-->>S: additionalContext: memory pointer
  ```
- **Stop** — the one-shot nudge: a claimed-but-open plan item blocks the
  turn ONCE with a reason naming the alternative (`plan_complete` /
  `session_plan_claim`). Stop is also Helm's "turn ended" signal: the
  activity dot leaves green, which drives phone "Finished" alerts
  and operator builder checks — the agent never announces it is done.
  The second Stop always passes; the cap is 1 by decision and not
  configurable. `StopFailure` is never blocked or retried — a red alert may
  accompany the event without changing that decision. G8's loop decision
  (below) runs BEFORE this nudge on the same event; exactly one block is
  ever emitted per Stop. Two overrides silence every Stop block: a pending
  compact (the turn must end so `/clear` lands — Quick Compact sends an even
  Esc burst first to unwedge the composer), and a breaker of 10 blocks per
  session within 2 minutes (a CLI that keeps re-stopping is not listening).
  Open todos add their own reminder to the same block: it lists them and asks
  the LLM to finish, mark done or delete them. It fires once per open list
  (keyed by the open todos' ids), not once per user turn: a session waiting on
  other LLMs gets a turn per reply, and the same list must not nag on each one.
  A changed list (a todo added, or one done while others stay open) re-arms it.
  The ETA reminder works the same way, once per estimate (keyed by its `setAt`),
  so a re-set ETA is said once more.

```mermaid
flowchart LR
    H[HookEvent] --> I{ContextInjector}
    I -->|SessionStart| A["plan + drafts + handover<br/>800/2500 caps"]
    I -->|UserPromptSubmit / Copilot transformed| B["prompt rules<br/>+ suggestions + nudges<br/>+ amber/red prompt alert"]
    I -->|Stop| C["stop block, ONCE<br/>cap = 1"]
    I -->|other hooks| R1["red alert on every hook"]
    A --> E["encodeAdditionalContext<br/>claude/codex: nested under<br/>hookSpecificOutput.hookEventName<br/>copilot: flat"]
    B --> E
    C --> D["encodeStopBlock"]
    E --> R[200 reply body]
D --> R
R1 --> R
    I -->|nothing worth saying| N[null → 200 {}]
```

### Context-pressure alerts and editable injections

Helm uses the session's last known token reading and the existing context
limits: configured amber/red token counts when set, otherwise 75%/90% of the
known context window. Amber is added once to each user or Helm prompt while
above amber and at or below red. Red is added on every hook while above red and asks
for `session_quick_compact` ASAP. Both reminders list `session_compact`,
`session_compact` with `handover`, and `session_quick_compact`. They never
deny a hook, block a stop, set Codex `continue:false`, or replace native CLI
compaction. Hook output contracts vary: Copilot's `preCompact` ignores output,
Claude's `StopFailure` ignores output, and Codex's `PreCompact` surfaces a
warning instead of adding model context. Helm still emits red on those hooks,
but those provider events cannot deliver it to the model. None of these paths
alter compaction.

Settings → CLI Integrations → **Hook injections** is a master/detail editor for
each text injection, including dynamic wrappers and both alerts. Template values
such as `{{tokens}}`, `{{red}}`, and `{{content}}` are replaced when the hook
runs. Each edit autosaves to `settings.yaml`; **Reset defaults** removes the
overrides and restores the shipped templates.

**Factory wording.** Five injections have a second template for factory roles
(factory manager, sequence manager, worker, reviewer), which run unattended:
`sessionInstructionsFactory`, `helmMsgRulesFactory`, `todosPromptFactory`,
`stopTodosNudgeFactory`, `stopEtaNudgeFactory` (`FACTORY_VARIANTS` in
`hook-injections.ts`). Each sits next to its base in the editor. Where the interactive
text says "park it and stop" or "stand by for the reply", the factory one says "ask
`{{askWho}}` and keep on with unblocked work". The factory session instructions also
replace the user's personal start rules ("plan first, wait for my confirmation"), the
rules that stalled a sequence manager in UAT (U3). One decider, `escalationOf` in
`role-context.ts`, picks the audience: null for an interactive session (ad hoc or no
role), which gets byte-identical text; otherwise who the role asks (FM: the user via
`factory_ask`; SM: its factory manager, `factory_ask` only for what the FM cannot
decide; worker and reviewer: their sequence manager). The PTY-path `[HELM_MSG_RULES]`
directive uses the same decider. A variant has no per-CLI switch of its own: turning
off the base injection turns off both wordings.

**Per-CLI switches.** Wording is global; *whether* an injection is sent is per
CLI type. Settings → Tools → (tool) → **Behaviour → Hook injections** is a table
of every injection with an On checkbox, saved as `disabledHookInjections: [id…]`
on the CLI type in `cli-types.yaml` (absent = all on). Why per CLI: a reminder
that helps one model (e.g. the TODO or ETA nudge) is noise for another.

One chokepoint: `withDisabledHookInjections()` blanks disabled ids in the
session's overrides, so every renderer yields `''` and the injector drops empty
parts — a response with nothing left stays silent. Stop is the exception that
is checked up front: a disabled Stop nudge must not block, and a disabled
`loopStopBlock` must not even consult the loop driver (`stopBlock` advances its
state). Read live per hook call — no reinstall. `closeSaveMemories` is not in
the table: it is a PTY prompt with its own *Save memories on close* toggle.

The encoders (`src/session/hooks/hook-encoder.ts`) matter: Claude and Codex
silently IGNORE a top-level `additionalContext` — it must nest under
`hookSpecificOutput.hookEventName`. Copilot wants it flat. Getting the shape
wrong is a silent no-op, which is the worst kind of bug: everything looks
wired and nothing arrives.

### The hint-only suggester

`src/session/hooks/suggestion-scorer.ts`. On UserPromptSubmit, skills and
memories are scored against the prompt — **BM25 (MiniSearch, the same
engine as `memory_search`) over name + description + declared triggers**,
with stop words dropped — no model, no download, no worker; the index is
built per prompt and discarded. The query is the prompt after the transcript
strip (`cleanText` in `transcript-strip.ts`): the `[HELM_MSG]` envelope JSON,
injected `HELM_*` blocks, hook lines and `<system-reminder>` text are removed,
because their ids and JSON keys out-voted the human text on partial matches.
The payload is `(type/id (name))` TUPLES ONLY:

```
possibly related: skill/graphify, memory/f412c44b (helm-chain-stall-recovery)
```

The id is the ADDRESS — it is what `skill_get` / `memory_get` take, and names
are not unique. The name is the LABEL — without it a pointer is a bare UUID
the recipient must FETCH just to judge relevance, which is the exact cost the
tuples-only design exists to avoid (G7). The name is appended only when it
adds information the id lacks (`skill/graphify` never renders as
`skill/graphify (graphify)`); an empty name degrades to the id form, never
`()`. Names never carry the characters that build the line format (comma,
parens, newline), so a name cannot forge another tuple.

The agent fetches what it wants via `skill_get` / `memory_get`, or ignores it.
A miss costs nothing; a hit costs ~15 tokens. There is no "inject body" tier
to tune and never will be. A prompt that NAMES a candidate bypasses scoring.
Caps: top-1 (a second-best hint is usually noise), 400 bytes — a cap that bites drops whole pointers, never splits
one; once per item per session; below threshold sends
nothing (that is the common case and it must be free). Candidates are
pre-filtered (`src/session/hooks/suggestion-candidates.ts`): skills visible
to the session's project, that project's live (non-dormant) memories, and
the asking session's own session-bound memories — never another session's
(see [auto-memory.md](auto-memory.md#auto-recall)). `Trigger:` phrases declared in a
description (`Trigger: /graphify`) beat any inference. Known, accepted
weakness: BM25 misses oblique phrasing; revisit only with evidence from real
use.

Precision rules — each closed a measured source of false hints (long
queries and message envelopes cleared the floor on scattered coincidences):

| Rule | Why |
| --- | --- |
| A candidate needs **2+ distinct matched query terms**, at least one in its **name or triggers** | One shared word is coincidence; a description-only match is not intent |
| Past 8 usable query terms the score is scaled by `sqrt(8 / terms)` | A 2KB query must not outscore a focused prompt by volume |
| **No fuzzy matching**; **prefix matching on the name only** (terms > 4 chars) | Typo slack matched unrelated words (`shared` → `share`); a stem of the name is still intent |
| Declared triggers and named candidates match as **whole words** | `deploy` never fires inside `redeployment` |

```mermaid
graph LR
    Q[query terms] --> N["name search<br/>prefix, boost 3"]
    Q --> B["description + triggers<br/>exact, triggers boost 2"]
    N & B --> E{"2+ terms and<br/>name/trigger hit?"}
    E -- no --> Z[score 0]
    E -- yes --> D["sum x length damping"]
    D --> T{">= floor 3.5"}
    W["whole-word trigger"] --> X[score 10]
```

Completed tool calls are not scored: a query built from tool arguments and
results was mostly noise that cleared the floor on partial matches, so only
the prompt path hints.

### Dual-path rules delivery

The inter-session rules reach a session two ways, per recipient:

1. **Prepended** into the message (the path that works everywhere — today's
   behaviour, kept byte-identical).
2. **Injected** out-of-band via the UserPromptSubmit hook when the recipient
   can — the transcript stays clean.

The choice is ONE capability check (`src/session/hooks/hook-capability.ts`)
wrapped by the G9 reminder-delivery resolver (`src/session/reminder-delivery.ts`)
and consulted by each delivery surface — the MCP delivery service and the
remote chat path. Hooks block present AND provider injects on
UserPromptSubmit (claude, codex) AND the block reads back
`installed`/`outdated` from disk — otherwise false, which means "prepend as
today". Every failure answers false: a disk error can degrade to the old
behaviour, never break delivery. Sessions without hooks see zero change, and
both paths coexist because the check is read live per recipient.

**Loop driving (Stop + block restarting the turn) was deliberately dropped**
from G4 — remote control of the agent loop with a credit card attached is not
shipped, not built, and its guards (max auto-continues, visible counter, kill
switches) were never implemented. If it ever lands, it inherits the
StopFailure-never-retried rule above.

## Reminder delivery (G9) — the inventory, and a visible mode per reminder

Helm accumulated several ways of telling a session something, all predating
hooks and all spending prompt tokens on every message. G9 migrated the
STANDING ones onto the hook channel and made the choice visible. **This is a
migration of delivery, not a cull** — the message still needs saying; only
how it reaches the session changed.

### The inventory — every place Helm injects standing text into a session

| # | Standing text | Defined in | Delivered by | Classification |
|---|---------------|-----------|--------------|----------------|
| R1 | Inter-session rules `[HELM_MSG_RULES]` (prepend builder + injected static) | `src/session/intersession-directive.ts` | `HelmSessionDeliveryService` prepend / `ContextInjector` inject; gated per CLI type by `helmPreambleForInterSession` | **move** — dual-path since G4, now mode `helmMsgRules` |
| R2 | Remote chat reply rules for a phone message while the user is away | `src/session/intersession-directive.ts` (`HELM_REMOTE_HOOK_RULES`) | `ContextInjector` injects for mobile-origin `[HELM_MSG]` prompts on the remote channel | **keep** — editable as `remoteChatRules`, delivered by `remoteChatInstruction` |
| — | `expectsResponse` reply-routing tag on the envelope opening | `helm-session-delivery-service.ts` | prepend only | **keep inline** — per-sender dynamic content, not a standing rule |
| — | Mess pokes (`[HELM_MESS] N new — call mess_check`, join line) | `src/session/mess-notifier.ts` | `sendSystemReminder` PTY write | **keep inline** — the unread count IS the message (per-event content); the per-CLI-type `messReminders` flag already is its off-switch |
| `sessionInstructions` | Session instructions (was the spawn init prompt `Call session_info…`) | hook injection, group Session start | SessionStart | **moved** — hooked CLIs get it as start context; the user's first prompt starts the turn. `initialPrompt` stays for per-CLI first messages and hookless CLIs |
| — | Handover paste, `session_clear` context note, large-text temp-file notices | handover-delivery / delivery service | PTY | **keep inline** — one-shot per-message payloads |
| — | Mission reminder `[HELM_MISSION]` on every prompt | `src/session/hooks/context-injector.ts` | `ContextInjector` inject only | **hook-only, no mode** — no prepend twin, so a G9 mode would offer a `pty` option that does nothing |
| — | G2 deny reasons | `cli-types.yaml` `hooks.denyRules` | PreToolUse deny response | not injected text — event-driven enforcement, delivered exactly when relevant |

Remote-chat reminders use the configured remote-chat rules and delivery setting.
### Delivery modes

Per reminder, in Settings → CLI integrations → **Reminder delivery**:

- **hook** — injected out-of-band; costs nothing per message. Falls back to
  prepend when the recipient's CLI cannot inject (no hooks installed, or a
  provider that drops UserPromptSubmit output — Copilot) and the pane SHOWS
  the fallback per CLI rather than silently doing it.
- **pty** — prepended, as today. The user's choice beats the capability: a
  hook-capable recipient still gets the prepend.
- **off** — suppressed on both paths.

The defaults reproduce today exactly, so an upgrade changes nothing until the
user chooses: `helmMsgRules`/`remoteChatInstruction` default to `hook`
(G4's auto dual-path IS today's behaviour). Settings live in `settings.yaml` under
`reminderDelivery`; malformed values are dropped, never misrouted. IPC:
`config:getReminderDelivery` / `config:setReminderDelivery` via the preload
`config` domain (invariant 3).

One resolver decides everything (`src/session/reminder-delivery.ts`):
`resolveReminderDelivery(reminder, mode, capable)` is PURE; the per-recipient
factory wraps the ONE capability check from G4 (no second notion of "can this
session receive injected rules"), and every surface consumes it — the
delivery services decide whether to prepend, the injector decides whether to
inject, so **one message never carries a prepended rule and its injected
twin**. Inside the injector capability is always true (a hook firing IS the
proof). Injected reminders share the existing G4 byte budget (800/source,
2500 total) and are pushed first in the payload, so they cannot silently
crowd out the suggester pointer or nudges; plan/draft/handover ride
SessionStart, a different event with its own budget.

## Ranking signals (G5) — adjacency, scope, recency, usage

BM25 matches words, not meaning. G5 adds four signals **behind the same
`SuggestionScorer` interface** (`BoostedSuggestionScorer` in
`src/session/hooks/suggestion-scorer.ts`), composed explicitly on top of
BM25 — still no model, no download, no network, no background index (scoring
is on demand, decided for G4/G5 and not re-derived here):

```
final = base(BM25) + adjacency + scope + recency + usage
```

Every contribution is on the log line
(`[HookSuggestSignals] skill/x base=… adjacency=… scope=… usage=… recency=… final=…`)
— explainability is the entire reason this exists instead of a model, so
there is no opaque blend.

**THE RULE, decided and pinned by tests: the threshold is BM25's job.** The
base decides who passes `MIN_SCORE`; the signals **reorder passers only**.
No signal — not adjacency, not a hundred recorded fetches — may lift a
candidate over the line. A signal that could decide would create a
self-reinforcing loop: an item gets suggested, being visible makes it more
likely to be fetched, being fetched raises its weight, which makes it
suggested again. Over weeks the ranking drifts toward whatever was suggested
early rather than whatever is relevant, and every individual suggestion looks
plausible while it happens. Do not "improve" this into a rescue/bonus that
can cross the threshold; if real use shows relevant items consistently
sitting just below the line, that is EVIDENCE, and a bounded rescue becomes a
deliberate follow-up with a number attached.

```mermaid
flowchart LR
    P[prompt] --> B["BM25 base<br/>threshold = BM25's job"]
    B -->|"passers only"| S{G5 boosts}
    G1["memory_graph edges<br/>to passers"] --> S
    G2["workspace: claimed plan,<br/>sequence siblings, plans sharing<br/>a bound context node"] --> S
    S1["scope: project-scoped<br/>skill over global"] --> S
    S2["recency: age decay<br/>over the window"] --> S
    S3["usage: fetched-after-suggested<br/>co-occurrence weights"] --> S
    S --> F["re-sorted passers →<br/>top-3 / 400-byte tuples"]
```

| Signal | Evidence | Default | Configuration |
|--------|----------|---------|---------------|
| adjacency | memory_graph edge to a passer; workspace membership (a memory whose `planId` is the claimed plan, a sequence sibling, or a plan sharing a context node bound to that plan/sequence) | +1.0 per anchor, cap 2.0 | `suggestionScoring.adjacencyPerAnchor` / `adjacencyMax` |
| scope | project-scoped (`allProjects: false`) skill over an equal global one; memories are pre-filtered to the project, so the signal is not theirs | +0.75 | `suggestionScoring.scope` |
| recency | linear age decay of a memory's `createdAt` to 0 over the window | 0.75 max over 30 days | `suggestionScoring.recencyMax` / `recencyWindowDays` |
| usage | co-occurrence counts between the item and the prompt's usable terms | +1.0 per count, cap 2.0 | `suggestionScoring.usagePerCooccurrence` / `usageMax` |

Weights are configuration, not buried magic: the `suggestionScoring` section
of the user's `settings.yaml` overrides any field, absent fields use the
shipped defaults, and a malformed section degrades to the defaults.

### Usage feedback — what is recorded, and what never is

**Privacy boundary:** the store records ITEM IDS (the same tuples the
suggester emits) and TERM CO-OCCURRENCE counts — single lowercased words,
stopword-stripped. **Prompt text is never recorded**: no sentences, no
messages, no transcript. That is stated here deliberately — a silent prompt
log would be a nasty surprise for a user.

The loop is narrow. When a suggestion payload goes out, the suggester notes
the sent tuples and the prompt's usable terms (in memory only). When the MCP
dispatcher sees `skill_get` / `memory_get` succeed for one of those tuples,
within a 15-minute window, the co-occurrence counts increment; anything else
— fetches with no matching suggestion, fetches long after, peers Helm cannot
identify, failed fetches — records nothing.

- Storage: one JSON file, `<configDir>/suggestion-usage.json` (the per-user
  app-data dir — never the repo, invariant 4), partitioned by project ID.
  Every write is fail-open. Version-1 global feedback migrates to the
  `unattributed-legacy` partition and remains visible, but never affects a
  project's ranking. Sessions without a resolvable project neither record nor
  receive a learned usage boost.
- Hit rate: every item in a sent payload counts as `sent`; the first
  correlated fetch of it (same session, within the window, any project or
  none) counts as `fetched`, so a re-read is not a second hit. Pending hints
  are kept per item, so a later payload never hides an earlier one. The
  counters (ids and numbers only) live in the same file under `hits`, and
  the pane's summary (`hooks:getSuggestionUsage`) reports `sent`, `fetched`
  and `hitRate` overall and per item — the measure of whether a scoring
  change actually helps. Reset clears them too.
- Inspect and reset: Settings → Auto memory → "Suggestion learning" shows all
  learned items in a searchable master/detail view. The type chips filter
  memories, skills, or both; the project selector can report across projects,
  inspect one project, or inspect Unattributed legacy. All-project reporting
  does not combine learning for scoring: each suggestion reads only its own
  project's partition. The detail shows association counts, topic terms, and
  recent correlated fetch times. Reset all clears every partition after a
  confirmation.
- Fresh install: no history → every usage boost is 0, no links means no
  adjacency, and all-zero signals produce output **identical to bare G4** —
  pinned by a whole-layer regression test, not just a unit.

## Loop driving (G8) — Stop-block continuation gated on `autoImplement`

The Stop hook can decline to end a turn: reply `{"decision":"block",
"reason":...}` and the CLI starts another turn with the reason as its prompt.
That is remote control of the agent loop without touching the PTY — and, left
ungated, an infinite loop with a credit card. G8
(`src/session/hooks/loop-driver.ts`) ships it only because the exit condition
turned out to be a question Helm already answers.

**Loop driving never decides for itself.** It reads three facts that already
exist, recorded before the loop started:

1. **`autoImplement` on a follow-up plan is the go/no-go.** Its existing
   meaning — "this ready follow-up may be picked up automatically once its
   prerequisite completes" — is already consent, per plan, in the DAG.
   Unticked means the loop stops there. There is NO other consent surface:
   **ticking auto is consent to unattended continuation** of the chain.
   (G10 removed the brief per-session `session_set_loop_driving` opt-in —
   it was a second place to say yes, and therefore a second place to
   forget.)
2. **`followUpPlans`, already returned by `plan_complete`, is the what-next.**
   `plan_complete` reports the completion (and its follow-ups) to the
   `LoopDriver`; Stop asks the DAG rather than guessing. An empty list is a
   natural terminator. Eligibility is re-read LIVE at Stop time — still
   `ready` (precursors done), still `autoImplement`, and not claimed by
   anyone (another session claiming the follow-up kills the chain).
3. **`completionRecap` is a QUALITY gate, never a continuation gate.**

### Two separate gates on the same Stop event

"Is this finished properly" and "should we keep going" feel similar and must
not be merged — conflate them and the loop argues with itself about whether
it is done:

| | CONTINUATION | VERIFICATION |
|---|---|---|
| gated on | `autoImplement` (follow-up) + global kill switch | `completionRecap` (completed plan) |
| may repeat | yes, to the cap (default 5) | no — capped at 1, not configurable |
| default | on unless the kill switch is set | always on (works with the kill switch off) |
| asks | "start P-xxxx" | "confirm what you verified" |

Continuation is checked FIRST. Exactly one block is ever emitted per Stop
event — never two stacked. The G4 one-shot Stop nudge still runs after both,
untouched, and independently.

```mermaid
flowchart TD
    S[Stop fires] --> L{completion recorded<br/>by plan_complete?}
    L -->|no| N[allow the stop]
    L -->|yes| O{global kill switch on?<br/>(hooks.loopDriving.enabled)}
    O -->|no| R{completionRecap set<br/>and not yet asked?}
    O -->|yes| F{follow-up live: ready,<br/>autoImplement, unclaimed?}
    F -->|no| R
    F -->|yes| P{progress since last Stop?<br/>edit / commit / completion}
    P -->|no| N2[allow the stop — spinning is the failure]
    P -->|yes| C{under the cap?}
    C -->|no| FL[allow + flash the user once]
    C -->|yes| B[block: start P-xxxx]
    R -->|yes| RB[block ONCE: do your recap]
    R -->|no| N
```

### Hard stops — all of them required

- **Cap**: consecutive auto-continues, default 5 (`hooks.loopDriving.
  maxAutoContinues` in settings.yaml). At the cap the stop is allowed and the
  user is flashed once — even with work still outstanding.
- **Never auto-continue on `StopFailure`.** The turn died on an API error;
  retrying a usage-limit stall in a loop is the worst case this feature can
  produce. `StopFailure` also resets the loop state outright.
- **No measurable progress since the last Stop → stop.** Progress ticks are
  edit-shaped tools, `git commit` commands, and plan completions. Spinning
  is the real failure; stopping early is not.
- **A genuine user prompt ends the chain.** The user typing is the strongest
  signal they have taken the wheel — the recorded completion is cleared, not
  just the counter. The chain re-arms naturally on the next `plan_complete`.
  (Our own block reason coming back as a prompt is consumed, not counted.)
- **Visible counter.** `SessionInfo.loopContinues` (ephemeral) drives a 🔁
  badge on the session row — an active loop must never be invisible.
- **One consent surface, one brake.** `autoImplement` on the plan is the
  ONLY opt-in — ticking it means consenting to unattended continuation of
  the chain. The global kill switch (`hooks.loopDriving.enabled: false` in
  settings.yaml) is the ONLY opt-out: it outranks every ticked box and is
  read live mid-loop. (G10 removed the per-session opt-in; a stale
  `loopDriving` key in a pre-G10 sessions.yaml is silently dropped on load.)
- The verification block never counts toward the continuation cap, and vice
  versa; the recap is also skipped on the Stop the cap itself ends.

> **Sweep your plans before relying on this.** `autoImplement` predates
> auto-continuation, and it may already be ticked on plans whose authors did
> not mean "chain into this unattended". Review ticked boxes on existing
> plans and untick any that should not continue — Helm will not do that for
> you.

## Config locations (user-level, install once)

| CLI | File | Shape |
|-----|------|-------|
| Claude Code | `~/.claude/settings.json` → `hooks` key | nested matcher-groups |
| Codex | `~/.codex/hooks.json` | nested matcher-groups |
| Copilot | `~/.copilot/hooks/helm.json` (Helm-owned file) | flat entries, `version: 1` |

Those are the default login folders. A CLI type whose env sets
`CLAUDE_CONFIG_DIR` / `CODEX_HOME` logs in elsewhere and needs its own install —
see [Login folders](#login-folders-second-accounts).

All three merge config layers, so Helm writes ONE owned block and never
touches the rest. Helm-owned entries are identified by the shim path inside
their `command` — not a marker field — so nothing depends on the CLIs
tolerating unknown keys. Uninstall removes exactly those entries; the
Helm-owned Copilot file is deleted only when it holds nothing of the user's.

Command strings quote a part only when it contains whitespace. Codex spawns
hook commands with **no shell quote handling**, so a fully-quoted command
(`"python" "C:\…\shim.py" …`) fails to spawn there — "Hook failed, exit 1" on
every event, every hook feature silently dead. The default install path
(`<appData>/Helm/config/hooks/`) is space-free, so commands go out unquoted
and work everywhere; a spaced shim path still gets quoted for Claude Code and
Copilot (they shell out via `cmd /C`), and codex logs a warning because no
quoting strategy can save it there.

> **First write outside Helm's tree.** This is the first code in Helm that
> writes to a directory Helm does not own. It is the user's own CLI config,
> not the repo working tree (invariant 4 is about the repo), but the courtesy
> is the same: one owned block, nothing else touched.

Registered events are `SessionStart`, `UserPromptSubmit`, `PreToolUse`,
`PostToolUse`, `PreCompact`, `Stop`, plus Copilot's `userPromptTransformed`
and Claude-only `StopFailure` (G3's reported stall; the normaliser rejects it
from any other provider). Copilot entries run in native camelCase mode; Codex
non-managed hooks must be reviewed via `/hooks` before they run — trust is
keyed to the hook's hash, so changes re-trigger review.

## Login folders (second accounts)

Hooks live in the folder the CLI logs in under. A second Claude or Codex
account is the same CLI pointed at another folder through env set on a CLI
type — `CLAUDE_CONFIG_DIR` for Claude, `CODEX_HOME` for Codex — so installing
into `~/.claude` / `~/.codex` leaves it unhooked. Install state is therefore a
fact about the **folder**, not the provider.

```mermaid
flowchart LR
    T1["CLI type: Claude<br/>(no env)"] --> D["~/.claude<br/>default folder"]
    T2["CLI type: Claude (work)<br/>CLAUDE_CONFIG_DIR=D:\acc\work"] --> W["D:\acc\work"]
    T3["CLI type: Claude (work, yolo)<br/>CLAUDE_CONFIG_DIR=D:\acc\work"] --> W
    D --> S1["status read off disk<br/>settings.json"]
    W --> S2["status read off disk<br/>one Install covers T2 + T3"]
```

- **Derivation** (`src/session/hooks/login-folders.ts`, pure): a CLI type's
  folder is its own env value, else the Helm process env (a spawned CLI
  inherits it), else the CLI default. A blank value means default; the default
  path written out (trailing slash, other case on Windows) is still the default.
  Only a fully qualified folder (a drive letter, or `/x` off Windows) that is
  not a drive root and not a UNC share is installable. Anything else — relative
  (the CLI resolves it against its own cwd, which Helm cannot know), `\\x` or
  `C:x` (which Windows half-qualifies), a network share, a volume root — is
  listed with the reason but never installable. Copilot has no such variable.
- **Grouping**: CLI types that resolve to the same folder share one entry; each
  provider's default folder is always listed, even with no type on it.
- **Per-folder everything**: the installer takes an optional login folder
  (`installCliHooks` / `uninstallCliHooks` / `readHookIntegrationStatus`), so
  install stays idempotent per folder and only Helm's own entries in that
  folder's file are touched. The user's other hooks and keys survive verbatim.
- **Capability follows the folder**: the `hooked` flag and the rules-via-hooks
  check read status in the CLI type's own folder (`hook-capability.ts`). A
  session on a second account is not treated as hooked just because the
  default folder is — which used to leave its dot and cache timer waiting on
  events that never came.
- **Statusline backup per folder**: the default folder keeps
  `helm-claude-statusline.json`; any other Claude folder gets
  `helm-claude-statusline-<hash>.json`, and its statusline command passes that
  name to the shim (`... helm-hook-shim.py statusline <name>`). The shim only
  accepts that exact filename shape, so the argument cannot become an arbitrary
  path. Without this the second account's wrapper would overwrite the first
  account's saved original status line. A wrapper that arrives naming another
  backup (a settings file copied between accounts, a moved or re-spelled folder)
  has its original carried across to the folder's own backup on install, and
  uninstall falls back to the backup the wrapper names — the key is only dropped
  when no original exists anywhere.

IPC (preload `config` domain): `hooks:getLoginFolders`
(`hooksGetLoginFolders`) returns one entry per folder — provider, `dir`,
`isDefault`, `installable`, `status`, `configFile` and the `cliTypes` sharing
it. `hooks:install` / `hooks:uninstall` take `(provider, loginDir?)`; no
`loginDir` means the provider's default folder. A given `loginDir` must be a
folder a configured CLI type of that provider actually uses, matched by resolved
path (`..`, case and trailing separators reach the listed folder or nothing).
That bounds what the renderer can ask for; it does not bound the admin, whose
tool env can name any local folder. The same admin guard (and, in a sandbox, the
same refusal) applies as for the default-folder install. The renderer mirror
is `useHookLoginFolders` (`renderer/composables/`); Settings → CLI integrations
shows a **Login folders** section, only when a second-account folder exists,
with Install hooks / Remove per folder. `folderOfCliType` / `needsHooks` are
there for the tools page to put an "Install hooks" button on a CLI type whose
folder lacks them.

## Python detection

Python is **not** guaranteed on an end user's machine — Helm ships as a
packaged EXE. The installer probes for a working interpreter
(`python`, `python3`, `py -3`) at install time: found → install; not found →
install **nothing** and show "Python not found" in the pane. A hook config
pointing at an interpreter that isn't there is a feature that silently does
nothing, which is worse than one that visibly refused. The probe is written
generically (resolve an interpreter, verify it runs) so a curl fallback would
be a few lines later — deliberately not built (YAGNI).

## Settings pane

Settings → CLI integrations (`renderer/components/settings/pages/CliIntegrationsTab.vue`):
one row per canonical provider — Claude Code, Codex, Copilot — **owned by
code** (`src/session/hooks/hook-providers.ts`), not by cli-types config.
The hooks block used to live on each CLI type entry, so a machine whose CLI
types are custom UUIDs (shipped defaults never overwrite an existing config)
lost its rows entirely; install/uninstall are now keyed by PROVIDER and the
three rows always appear. Status is read off disk every time — never a
stored flag — and reports `installed` / `outdated` / `not-installed` /
`interpreter-missing`, plus the G9 `canInject` flag (false for providers
that drop UserPromptSubmit output). Each row also shows the **registration
code ready to copy** — the target config file and the exact hook block a
fresh install would write, built by `buildHookSnippet` from the SAME
builders the installer writes with, so copy and install cannot drift. A
missing interpreter renders as a `<python>` placeholder, never a fabricated
path; manual unregistration is described per provider (delete the shim
entries / delete the Copilot file), and the Remove button does the same
surgery automatically. IPC: `hooks:getStatus` / `hooks:install` /
`hooks:uninstall` via the preload `config` domain (`hooksGetStatus` /
`hooksInstall` / `hooksUninstall`) — the snippet rides `hooks:getStatus`,
no channel of its own.

Provider mapping is where the user's own CLI types meet the providers. It
lives per tool on **Settings → Tools → Basics** (Provider: Claude / Codex /
Copilot / Other / plain shell), written at once on its own channel rather than the
editor's autosave; the same tool's **Hooks & safety** tab shows that
provider's deny rules read only. Every CLI tool must answer it: until it does, the
editor and `ConfigLoader.updateCliType` refuse to save the tool's other edits.
`CliTypeStore.load()` fills a missing provider once, inferred from its hooks block or
name/commands and otherwise Other (`provider: null`); an answer is never re-inferred.
API and ComfyUI tools need none. That top-level `provider` field is what
`hook-capability.ts` resolves (legacy hooks blocks are the fallback) and the only
thing startup-prompt rules and folder-trust answers go by; the
shipped `cli-types.yaml` entries carry it up front so first load stays
byte-pristine. IPC: `tools:setCliTypeProvider`.
CLI integrations then has the **Reminder delivery** section (G9, above). **Hook injections**
provides a master/detail editor for every hook-provided text, with autosave and
reset to shipped defaults.

## Remote channel affinity (G2 enabler)

A phone message over BLE/LAN sets the target session's `interactionChannel`
to `'remote'` in `mobile-chat-bridge.ts` (`markChannelAffinity`), only on the
transition. G2's "deny while the user is away from the desk" policy keys on
that value.

## Modules

| Module | Role |
|--------|------|
| `src/session/hooks/hook-normaliser.ts` | per-CLI fields → one `HookEvent`; canonical event set; Copilot aliases; per-CLI deny encoding |
| `src/session/hooks/hook-receiver.ts` | `EventEmitter` behind `/hooks`: correlate, log, emit `hook`; PreToolUse → policy plus alert responder, all other events → context responder |
| `src/session/hooks/hook-policy.ts` | PURE `(event, session, rules) -> allow / deny+reason`; fail open on everything unexpected |
| `src/session/hooks/context-injector.ts` | SessionStart and prompt context, amber/red pressure alerts, nudges, one-shot Stop block |
| `src/session/hooks/hook-injections.ts` | Shipped editable hook-injection templates and placeholder renderer |
| `src/session/hooks/loop-driver.ts` | G8: Stop-block continuation (autoImplement-gated, live follow-up reads, hard stops) + the one-shot completionRecap verification block |
| `src/session/hooks/suggestion-scorer.ts` | G4 hint-only suggester: BM25, tuples only, caps + once-per-item ledger |
| `src/session/hooks/suggestion-candidates.ts` | The suggester's candidate list: project skills and memories, plus the asking session's own bound memories |
| `src/session/hooks/hook-encoder.ts` | per-CLI additionalContext nesting and the stop-block form |
| `src/session/hooks/hook-capability.ts` | the ONE rules-via-hooks check behind both delivery paths; false on every failure |
| `src/session/reminder-delivery.ts` | G9: pure hook/pty/off resolution per reminder + the per-recipient factory wrapping the capability check |
| `src/session/intersession-directive.ts` | the inter-session rules in both delivery forms — prepended builder + static injected blocks |
| `src/session/hooks/hook-tracker.ts` | G3: the `hook` stream's first subscriber — activity edges, durable `hookStall`, plan progress, the PreCompact snapshot (composed by Helm, transcript attached) |
| `src/session/hooks/hook-installer.ts` | interpreter probe; install/update/remove of the Helm-owned block; status from disk; the copy-ready snippet builder |
| `src/session/hooks/login-folders.ts` | PURE: a CLI type's login folder from its env, and the grouping of types that share one |
| `src/session/hooks/hook-providers.ts` | the canonical hookable providers (code-owned, not config-derived) + the CLI-type→provider inference the auto-migration uses |
| `src/config/hooks/helm-hook-shim.py` | the shared transport shim (fail-open) |
| `src/mcp/localhost-mcp-server.ts` | `POST /hooks` route, session-token auth |
| `src/config/cli-types.yaml` | `hooks:` block per CLI (provider, configPath, events, denyRules) |

Later groups subscribe to `HookReceiver`'s `hook` events (the HookTracker
already does); StateDetector's timing path and every existing session
behaviour are untouched without hooks.
