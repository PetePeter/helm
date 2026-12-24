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

## Kinds of note

A note says what it is and why to believe it, so a session can tell a checked
fact from a hunch. One list, `MEMORY_KINDS` in `src/types/memory.ts`; what each
kind demands is in `src/session/memory-kind-policy.ts`.

| Kind | Means | Must have |
|------|-------|-----------|
| `fact` | checked | `evidence`, in the same call |
| `guess` | believed, not checked | |
| `idea` | worth trying or looking into | a project |
| `question` | something to find out, no theory yet | |
| `deadend` | tried and failed | `scope` |
| none | reads as `unchecked`: nobody said | |

`unchecked` is only ever an answer or a filter. It is not stored and cannot be set.

```js
memory_create { kind: "fact", tldr: "The reconnect timer stops while the PC sleeps",
  content: "Why: … How to apply: …", files: ["src/link/reconnect.ts"],
  evidence: { quote: "no tick between 10:09 and 10:41", source: "link.log, 2026-01-31" } }

memory_create { kind: "guess", tldr: "The old connection is never closed", content: "…" }

memory_create { kind: "idea", tldr: "Show the link state in the title bar", content: "…" }

memory_create { kind: "deadend", tldr: "A longer timeout does not help", content: "…",
  scope: "30 s and 90 s, on Wi-Fi", revisitWhen: "the link moves to another protocol" }
```

| Field | Holds | Limit |
|-------|-------|-------|
| `evidence` | `quote` and `source` | 500 and 300 characters |
| `scope`, `revisitWhen` | where it applies, when to try again | 300 characters |
| `files` | the files it is about, from the project root, forward slashes | 20 paths |
| `planId`, `sessionId` | who created the note | set by Helm |
| `verifiedAt`, `verifiedByPlanId`, `verifiedBySessionId` | its last check | set by Helm |

The ids and dates come from the calling session and the plan it has claimed.
They are not tool arguments, so no session can speak for another.

### Verifying and correcting

```mermaid
stateDiagram-v2
    unchecked --> fact: evidence
    guess --> fact: evidence
    guess --> deadend: scope
    fact --> fact: new evidence = new last check
    fact --> deadend: scope + new evidence
    fact --> guess: no longer verified
```

- Evidence on a fact or a dead end records a check. The whole stamp is replaced:
  a session without a plan leaves no `verifiedByPlanId` of an earlier check.
- Changing the title or text of a verified note needs new evidence, or a step
  down to `guess` or `idea`. **Why:** the old evidence supported the old text.
  The old text is not kept.
- Evidence on a guess or idea is stored but is not a check.
- On update an empty `scope`, `revisitWhen` or `files` clears it.
- A refusal says what to pass, with an example: sessions read it, not people.

`memory_list` and `memory_search` return all of this except the evidence quote
(`evidenceSource` is there); `memory_get` has it in full. `memory_list` filters by
`kind` and by `planId`: notes that plan created or was the last to verify. The
Memories window filters by kind and links to both plans.

### Unchecked notes

Memories from before note kinds have no kind. They are not rewritten: they read as
`unchecked` until a session that needs one settles it, in one `memory_update` call.

```mermaid
flowchart LR
    U[unchecked] -->|kind fact + evidence| F[fact]
    U -->|new text + kind| C[corrected]
    U -->|"wrong: why"| W[wrong: hidden, kept]
    W -->|"wrong: empty, or Put back"| U
    W -->|a kind| C
```

- **The question comes with `memory_get`** (`settle`), nowhere else: that session chose
  the note and has its text to judge it by. Hooks, lists and search only say `unchecked`.
- **Once per session and note**, at its first read. Never to the author, for another
  project's note, a run result, a summary, a `[RING-ME]` watch or a wrong note.
  A look in the Memories window does not count as a read by the session.
- **Wrong** is for unchecked notes only; other kinds are corrected as above. Helm records
  the reason, time, session and plan (`wrong`). Text, links and `updatedAt` stay.
  Changing its text needs a kind, which lifts the mark. Lifting it removes the reason.

| A wrong note | |
|--------------|---|
| Left out of | `memory_search`, `memory_list` (also with `planId`), `similar`, linked notes in `memory_get`, hook lines, the plan's notebook |
| Still in | `memory_get` by id, `memory_graph`, `memory_export`, the Memories window (filter **Wrong**, **Put back**) |

**Preferences and rules of the user** can not be checked against code. They stay
unchecked and in recall, and sessions follow them. Only the user's own words confirm one
(quote them as evidence, source "user" and the date) or make it wrong. Helm can not
enforce this; the mark is visible and can be undone.

The Memories window shows how many notes are left to check in the project it shows.

Code: `src/session/unchecked-notes.ts`.

### When the plan closes

A plan is closed when it is done, or archived (rejecting a suggestion archives it).

| Note of the plan | After closing |
|------------------|---------------|
| `fact`, `deadend`, `idea`, `unchecked` | unchanged |
| `guess` | leaves recall, stays stored |

```mermaid
flowchart LR
    G[guess] -->|created by| P{plan closed?}
    P -- no, or no plan --> R[in recall]
    P -- yes --> S[only by id or planId]
    S -->|plan_reopen| R
    S -->|proven: kind fact| R
```

- **Nothing is written.** Helm asks the plan each time (`src/session/closed-plan-notes.ts`), so every
  way of closing gives the same result, and reopening brings the guesses back.
  A plan Helm cannot find counts as open.
- **Leaves recall:** `memory_search`, `memory_list`, `similar`, and as a linked memory in
  `memory_get`. **Still there:** `memory_get` by id, `memory_list` with `planId`,
  `memory_graph`, `memory_export` and the Memories window.
- **Not the same as dormant.** Reading such a guess does not bring it back, and reopening
  the plan does not wake a note that was set dormant by hand.
- A guess belongs to the plan that created it. A guess without a plan is never affected.
- A direct follow-up plan is told about the notes: see
  [directory-plans.md](directory-plans.md#handovers-to-follow-up-plans).

## Notes shared on a plan

What one session on a plan finds out reaches the others while they work, and
comes back after a compaction. A session is on a plan while it is among the
plan's claims, so a blocked or a second plan counts and a folder or sequence
does not. A note is on a plan when the plan created it or was the last to verify
it. Notes set aside (dormant) are left out.

```mermaid
sequenceDiagram
    participant A as Session A
    participant H as Helm
    participant B as Session B
    B->>H: claims the plan
    H-->>B: next hook: all its notes
    A->>H: memory_create fact
    B->>H: next prompt or tool result
    H-->>B: that fact, one line, once
    B->>H: compaction or clear
    H-->>B: all its notes again
```

- **The list**, on joining and after a compaction or clear: disputed notes, facts
  and dead ends, guesses, ideas, unchecked notes, newest first in each group.
- **News**, after that: a new or changed fact or dead end, a new question, and an
  open note that was taken, put back, returned or answered. A fact the session
  was told that is a guess or idea now is news too, or it would go on trusting it.
- Never told: the session that wrote it, a session that is idle (it hears at its
  next step), and that a note was deleted.
- One line per note, 800 characters per hook. A cut list ends with the
  `memory_list` call that returns the rest; cut news follows at the next hook.
- Needs CLI hooks and a session inside a project. See
  [cli-hooks.md](cli-hooks.md#plan-notes) for the events.

**Already told** is kept per session in `plan-note-told.json`, next to
`memories.json`: the plans whose list it got, the version of each note, the notes a cut
list left out, and the notes it knows about per file.
Losing the file means a session is told once more, never that it misses
something. Sessions that no longer exist are dropped when Helm starts.

### Disputed notes

`memory_link { fromId, toId, type: "contradicts" }` between two facts or dead ends
of one project marks both as disputed (`disputedWith`, on both records). Helm does
not look for contradictions itself, and `contradicts` links from before this
existed mark nothing. A link to another project's note stays a plain link: marking
would write to that project.

The mark goes from both notes when:

- the title, text, kind or scope of either one changes
- either one is deleted, or the link is removed or given another type

New evidence for the same text does not settle it. A partner that no longer
exists is dropped when the store loads. After a correction the link itself stays;
linking the pair again marks it again. An older Helm keeps the mark in the file but
does not clear it when it changes a note.

## Notes about a file

A session that reads or edits a file with notes gets one line about them, with the
tool result:

```
- src/link/reconnect.ts: 2 facts, 1 guess; 1 to check again, the file differs from when it was checked. fact <id>: "The reconnect timer stops while the PC sleeps" (check again). Also: <id>, <id>
```

```mermaid
flowchart LR
    R[Read or edit] --> P[path from the project root]
    P --> N{notes the session<br/>has not seen?}
    N -- no --> S[nothing]
    N -- yes --> H[hash the file] --> L[one line]
```

- **Once per session and file.** Again after a compaction or clear, and for a note that is
  new or was changed; the line is then about that note only. A note the session wrote, or
  saw in its plan's list or news, is left out. One that a cut list only counted is not.
- **The same file in every checkout.** A path in a linked worktree counts as that path in
  the main checkout, and must lie in a folder of the session's own project. The whole path
  has to match (Windows ignores case). A junction or `subst` drive is not followed.
- **Check again** compares content, never dates. Evidence on a fact or dead end stores a
  hash of each of its `files`, as the checking session has them (`checkedFiles`). Line
  endings do not count. No hash, no claim: notes checked before this existed, files above
  1 MB, and a file that takes longer than 200 ms to read. On another branch the
  file may really differ, and then the line says so.
- **Old memories** (unchecked, without `files`) count for a file when their text has a path
  with a slash that fits exactly one file of `git ls-files`. Helm loads that list in the
  background, hidden, at the first file a session of the project uses, and at most once
  every ten minutes after that. Without git only `files` counts. Nothing is written to the note.
- **Never shown:** wrong, dormant and held-back notes, guesses of closed plans, run
  results, summaries, watches, notes without a project or of another project.

Which tools count, per CLI: [cli-hooks.md](cli-hooks.md#notes-about-a-file).
Code: `src/session/plan-notes/file-notes.ts`, `file-paths.ts`, `project-files.ts`.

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
ring reminders, or similar-on-write suggestions. Questions stay out of them too.

An idea has no lifecycle and no link to a plan. To propose work, create a
suggested plan: see [directory-plans.md](directory-plans.md).

## The pool of a plan

The open notes of a plan (`question`, `guess`, `idea`) form its pool. Nobody hands
them out: a session on the plan takes one, and settles it or puts it back.

```mermaid
stateDiagram-v2
    [*] --> Free: memory_create on a plan
    Free --> Taken: memory_take
    Taken --> Free: memory_release { tried }
    Taken --> Free: session closed, or left the plan
    Taken --> Taken: 20 min: the holder is reminded
    Taken --> Taken: new evidence: the time starts again
    Taken --> Free: 30 min without new evidence
    Taken --> Stuck: third return in a row without new evidence
    Stuck --> Free: new evidence, a change by the lead, or the user
    Taken --> Settled: memory_update to fact or deadend
    Taken --> Settled: memory_release { answeredBy }
    Settled --> Free: the answering fact is deleted or no longer checked
```

```js
memory_take    { id }                       // { taken: true, note } or { taken: false, holder, free }
memory_release { id, tried: "30 s and 90 s: no change. Next: the socket log" }
memory_release { id, answeredBy: "<id of a fact or deadend>" }   // links the two as well
```

- **One winner.** A take is checked and saved in one synchronous step in the main
  process. The other session is told who has the note and what is still free.
- **One note per session**, across all its plans. Taking your own note again
  changes nothing and keeps its time. Taking a note is not claiming the plan, but
  only sessions on the plan can take its notes.
- **Stored on the note:** `taken` (session and time), `tried` (every attempt, only
  added to), `answeredBy`. They survive a restart. Every read leaves `answeredBy`
  out while the answering note is gone or no longer checked. None of them changes
  `updatedAt`: taking a note is not editing it.
- **Given back by Helm** when the holder is no longer on the plan: its session
  closed, it left, or the plan was completed. A claim that moves to another
  session does not take the note along. After a start Helm waits for the saved
  sessions, so a restart frees nothing by itself.
- Anyone who may update the note can settle it. Setting it aside frees it too.
- A question the user asks the plan comes first, and whoever takes it also answers the user: see
  [plan-chat.md](plan-chat.md).
- A note without a plan is in no pool and behaves as before.

Code: `src/session/plan-notes/note-pool.ts`.

### Time limits

**Why:** a session that is stuck on a note rarely notices it. Others get a chance,
and what was tried is written down.

| After | What happens |
|-------|--------------|
| 20 minutes | the holder is told once, at its next hook, how much time is left |
| 30 minutes | Helm puts the note back, and asks the session what it tried |

- **New evidence starts the time again:** `memory_update` with an `evidence` whose
  quote or source differs from what the note had, from any session. Rewording the
  note does not.
- **The times are dates on the note** (`taken.at`, `taken.evidenceAt`), so they
  survive a restart, and time while Helm is off counts.
- **Release first, ask second.** The note is free before Helm contacts the session.
  Nothing on it is lost or rewritten. The late update goes through
  `memory_release { id, tried }` and is added even when another session has the note
  by then; that session keeps it.
- **Settings → CLI integrations → Plan questions** sets both times (`notePool` in
  `settings.yaml`). Whole minutes, the reminder before the return, at most 1,440.

**Asking the session.** Helm ends the running turn with one Esc (or the stop action
of the CLI type), waits until the screen shows it is idle, and types the question. It
does so only when all of this is true (`src/session/can-type-into.ts`):

- the session runs, is not frozen, and is not stopped by a usage limit
- it was heard from since Helm started, so nothing is typed into a session that is
  still being restored
- no permission question or other choice is on its screen
- the user has no unsent text in its input box (`src/session/unsent-input.ts`)

Otherwise, and for every note that ran out while Helm was off, the session hears it at
its next hook. Until it was told, that is stored on the note (`released`).

**Stuck.** After three returns in a row without new evidence nobody can take the note.
Every return counts: put back, ran out, or the holder closed or left the plan. Helm
tells the lead of the last holder, also when that holder is gone, or the user when there
is no lead. A message to the user appears on the card of a session on the plan; without one,
Helm waits until there is one. It opens again
with new evidence, with a `memory_update` by the lead, or with **Let sessions take it
again** in the Memories window.

Code: `note-clock.ts` (the rules) and `note-deadlines.ts` (the sweep, once a minute) in
`src/session/plan-notes/`.

### Independent start

On a plan with two or more sessions, each writes its own first `guess` before it
sees the others'. **Why:** the first theory a session reads pulls it along.

- Held back: guesses by other sessions, in every `memory_*` tool and in the hook
  lines. Naming one by id answers how to get to see it, never "not found".
- Never held back: facts, dead ends, questions, ideas, the user's own guesses.
- A session that joins later writes its own guess first as well.
- A guess that became a fact still counts (`guessedBySessionId`).
- The Memories window and sessions that are not on the plan see everything. A read
  inside Helm shows everything unless it passes `hideGuesses`.

Code: `src/session/plan-notes/independent-start.ts`.

The hook asks a session for its guess once, and lists the others' guesses at the
first hook after it wrote one. When a colleague guesses later, its first guess is
told once to every session that has guessed; further guesses are not pushed. How the lines travel: [Notes shared on a
plan](#notes-shared-on-a-plan).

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
  `foreign` and the note details above (with `disputedWith`); never content or the evidence quote. `MEMORY_SEARCH_LIMIT` (5) caps `memory_search`, and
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
  (`graphDepth` defaults to 1) as id + tldr + kind, with the edge type on `via`.
  It records the read (`lastAccessedAt`, `recallSessionCount`) on that memory only,
  not on its neighbours. A read that cannot be recorded still answers.
  `recallSessionCount` counts each session once: the ids are kept in the file
  (`recallSessionIds`) and left out of replies. After an upgrade from an older
  version a session that read before may be counted once more, because only the
  last reader's id was stored.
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

A kind this version does not know, or a note field it cannot read, does not make
the store unreadable. That note reads as `unchecked`, and the raw value stays in
the file until an update sets that field. A check date outside what a calendar
holds counts as unreadable, and so does an idea without a project. An unreadable
idea is still kept out of reminders and suggestions, and keeps its size limit.

**Going back to an older Helm:** versions that know ideas but no other kind refuse to load a
store that holds a `fact`, `guess` or `deadend`. They show no memories and refuse
to save any, so the file keeps everything; the memories are back once a newer
Helm runs. Never delete or "repair" the file for this.

The file hashes of a check (`checkedFiles`) are only on facts and dead ends, so a version that
does not know them either refuses the store or keeps them. After a check by such a version
they no longer match its date and are ignored.

An older Helm does not know the mark of a wrong note and shows the note as any other.
Versions up to 5.0.13 also drop the mark and its reason when they save; the note itself
stays whole. They can only save a store without a `fact`, `guess` or `deadend`.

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
