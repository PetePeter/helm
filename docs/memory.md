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
not act on it. Its content is limited to 8,192 UTF-8 bytes. A session that
researches an idea adds the evidence, likely cost and risks to that same memory
with `memory_update`.

Ideas require a project-scoped session. They remain
available through explicit `memory_list` and `memory_search` calls with
`kind: "idea"`, then `memory_get` by the returned ID. Unfiltered list/search
still include every kind. Ideas do not enter automatic prompt hints,
ring reminders, or similar-on-write suggestions. In the Memories window the kind
filter beside Regex shows only **Ideas**, or only the ordinary **Memories**.

An idea has no lifecycle and no link to a plan. To propose work, create a
suggested plan: see [directory-plans.md](directory-plans.md).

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

## Dormant memories

`memory_set_dormant` sets a memory aside without deleting it.

| Path | A dormant memory |
|------|------------------|
| `memory_search` | found, marked `dormant: true` |
| `memory_get` by id | returned, and woken |
| `memory_list`, `memory_graph`, `memory_export`, `similar`, prompt hints | left out |

## Memories from older versions

Ideas once had a stage (`ideaStage`) and an edit date for it (`lastExpandedAt`).
Both are dropped on load, whatever they hold; every idea keeps its text, links
and dates. The old per-project session counters (`projectEpochs`,
`createdAtEpoch`) go the same way. Any other field of a memory that this version
does not know stays in the file across saves, and is not returned by the memory
tools.

Older versions could save a memory that only its own session could see
(`sessionBound`, with a `sourceTurn`). Both fields are dropped on load, so such a
memory is an ordinary memory of its project; its text, links and dates are kept.
One written by a session without a project stays private to that session and goes
with it, like any project-less memory.

## Memory guidance across the plan lifecycle

Plan work still cues the recalling and memorising system skills.

```mermaid
graph LR
    C[session_plan_claim] -->|cues| R[recalling<br/>search before work]
    P[plan_complete] -->|cues| M[memorising<br/>record what was learned]
```

- **recalling** (`sys-recall`) — search specific-to-broad, follow links, verify stale facts before acting.
- **memorising** (`sys-memorise`) — search first and update rather than duplicate, one atom per idea with why/how-to-apply, link it.

A user skill of the same type can shadow the recalling or memorising system skill.
