# Memory — a knowledge graph of small facts

Durable memories are meant to be **atoms**: one idea each, whose links add up
to more than the parts. Search finds the atoms; links carry the structure.

```mermaid
graph LR
    subgraph "project A (yours)"
        A1[RS485 needs 9600 baud] -- supports --> A2[Charger answers on Modbus id 1]
        A3[Wiring notes · summary] -- part-of --> A1
    end
    subgraph "project B (shared)"
        B1[Modbus timeout 200ms]
    end
    A2 -- example-of --> B1
```

## Why atoms

A 1–6 KB memory holds several ideas, so it matches too many searches and
links too vaguely. One idea per memory (soft cap ~300 chars, `ATOM_SOFT_LIMIT`)
makes each link say something precise. The cap is advisory: `memory_create`
returns an `atomHint` rather than refusing.

## Writing grows the graph

`memory_create` returns the new record plus `similar`: the 5 closest memories
the caller can find (any shared project), minus ones already linked. The AI is
told to link each related one with a type. Without this prompt nobody links,
and the graph stays a pile.

## Project watch-outs

If a warning or caveat should guide future sessions, save it as a project-scoped
memory with `memory_create`, one fact per memory and the evidence in its content.
Use `session_send_text` to alert a specific live session; use a memory for the
durable project note.

## Ideas

Use `memory_create { kind: "idea", tldr, content }` to capture an odd,
unexplained, or improvable observation for later investigation. Include what was
noticed, why it matters, and the evidence; save one observation per idea and do
not act on it while it is only a seed. Ideas start at `ideaStage: "seed"` and
their content is limited to 8,192 UTF-8 bytes. Stages are `seed`, `growing`,
`suggested`, `accepted`, and `rejected`; rejected ideas stay rejected.

Ideas require a project-scoped session and cannot be session-bound. They remain
available through explicit `memory_list` and `memory_search` calls with
`kind: "idea"`, then `memory_get` by the returned ID. Unfiltered list/search
still include every kind. Ideas do not enter automatic prompt hints,
ring reminders, similar-on-write suggestions, or the dream's faded/salient
review set. A later dream can list `kind: "idea"` explicitly.

Before creating an idea or converting a normal memory into one, the manager
compares its lowercased `tldr` tokens with rejected ideas in the same project.
Tokens are split on non-alphanumeric characters and tokens of two characters
or fewer are ignored. A Jaccard similarity of 0.6 or higher refuses the write
and names the rejected idea ID.

## Typed links

`memory_link { fromId, toId, type? }` — `supports`, `contradicts`, `part-of`,
`example-of`, `supersedes`; omitted = plain "related" (every pre-existing
edge). One edge per ordered pair: linking again retypes it. An unknown type
read from disk degrades to plain rather than failing the store.

## Search

`src/session/memory-search.ts` — MiniSearch BM25 over tldr (×2) and content,
any term matching, typo/prefix slack on longer words, stop words dropped
(`search-terms.ts`, shared with the prompt hint scorer). A literal substring
still matches, ranked last, so `deploy` finds `prepareDeploy`. `regex=true`
filters instead of ranking. The index is built per call: a store of tens to
hundreds of memories costs less to index than to keep a synced copy.

### Search is cheap, get is full

```mermaid
flowchart LR
    Q[memory_search] --> H["5 best hits · id + tldr<br/>matched = every match"]
    H -->|pick one| G[memory_get]
    G --> R[that memory in full]
    G --> N[its links · id + tldr]
    N -->|pick one| G
```

- **Why:** older memories run to several KB. Returning each hit in full, with
  its neighbours, let one search flood a small model's context and cost every
  caller tokens it did not ask to spend.
- **One shape for every caller.** A hit is `id`, `tldr`, `score`, `projectId`,
  `foreign`; never content. `MEMORY_SEARCH_LIMIT` (5) caps `memory_search`, and
  `matched` says how many matched so the caller knows to narrow the query.
  `regex=true` follows the same shape and cap.
- **Query expressions** (`src/session/memory-query.ts`): `AND`, `OR`, `NOT`/`-word`,
  parentheses, `"exact phrase"`, `word*`, `word~`, `a NEAR/n b`, `a ONEAR/n b`
  (ordered). An expression is a filter; BM25 over its positive words ranks
  the survivors. A plain query skips the parser — it already matches any term
  with typo and prefix slack, so there is nothing wider to retry.
  **Why:** 43% of agent searches were followed by another search within three
  calls, driven by "start narrow, then widen" guidance; one wide query plus
  an expression to narrow replaces that loop.
- **`memory_get`** returns the asked-for memory whole and everything it reaches
  (`graphDepth` defaults to 1) as id + tldr, with the edge type on `via`.
- **Not capped:** the Memory pane's search. It highlights every match on the
  canvas and its hits carry no content, so there is nothing to protect.
  `memory_graph` and `memory_export` are explicit dumps and stay full.

## Cross-project

```mermaid
flowchart LR
    S[session in project A] -->|search / get / link target| F{findable}
    F --> O[A's memories · boost ×2]
    F --> X[other projects' memories<br/>unless memory_private]
    S -->|create / update / delete / list / link source| W[A's memories only]
```

- Search covers every project that shares; own-project matches score ×2 and
  each hit carries `projectId` and `foreign`. A foreign memory is another
  repo's knowledge — the AI must judge whether it applies.
- Writing stays fenced (`owns` unchanged). Links may point across projects;
  that is how two similar repos share.
- `project_memory_private { projectId, private }` keeps a project out of
  everyone else's search. Absent = shared. `MemoryManager` without an
  `isProjectShared` policy keeps the old full fence.

## Session-bound memories

A memory Helm saves unattended is not project knowledge yet. It carries
`sessionBound: true` and stays private to the session that produced it
(`sessionId`) until a dream has read it and released the binding.

```mermaid
flowchart LR
    A[existing memory<br/>sessionBound] --> B{who asks?}
    B -->|its own session| V[visible: get · search · similar · list]
    B -->|any other session<br/>same project · other project · operator| H[hidden]
    B -->|a dream of the same project| DG[digest: read · rewrite · link · delete]
    DG -->|memory_update promote=true| P[ordinary project memory]
    M[memory_create] --> P
```

- **Why:** a small model writing on every turn would otherwise flood search,
  hints and `similar` for every session in the project.
- **One rule.** `MemoryManager.candidateRecords` drops other sessions' bound
  memories before project scope, read-all or cross-project sharing widen the
  set, so no read path can skip it. Hidden also means untouchable: update,
  delete, dormancy and link targets go through the same set.
- **One exception.** A running dream sees the bound memories of its own
  project, and only a dream may release a binding. See
  [dreaming.md](dreaming.md#digesting-session-bound-memories).
- **Edges too.** `edgesFor` drops any edge touching a hidden memory, rather
  than keeping it as a `missing` marker that would disclose its id.
- **Not in the project's shared pool.** `listProjectRecords` and the dream's
  faded/salient lists leave bound memories out (a dream gets them as a
  separate `bound` list).
- **Lifetime.** A bound memory in a project outlives its session, so the next
  dream can still digest it. One written by a project-less session goes with
  that session, as any session-private memory does.
- `memory_create` never binds; only first-party code can.

## Dreaming

Scheduled dreams use one editable global prompt to guide memory maintenance
across projects. The default covers splitting, merging, linking, and digesting
session-bound memories; Settings → Dreaming also provides per-project
addenda. See [dreaming.md](dreaming.md).

## Memory guidance across the plan lifecycle

Plan work still cues the recalling and memorising system skills. Scheduled
dreams use the global prompt instead, so the maintenance procedure is editable
for all projects without depending on a skill lookup.

```mermaid
graph LR
    C[session_plan_claim] -->|cues| R[recalling<br/>search before work]
    P[plan_complete] -->|cues| M[memorising<br/>record what was learned]
    S[scheduled dream] -->|global prompt| D[project memory maintenance]
```

- **recalling** (`sys-recall`) — search specific-to-broad, follow links, verify stale facts before acting.
- **memorising** (`sys-memorise`) — search first and update rather than duplicate, one atom per idea with why/how-to-apply, link it.
- **Scheduled dreams** — use the shared editable prompt and a project-specific addendum, if present; see [dreaming.md](dreaming.md).

A user skill of the same type can shadow the recalling or memorising system skill. Scheduled-run instructions come from the global prompt instead.
