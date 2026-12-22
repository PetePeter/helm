# Auto memory

Under **Settings > Auto memory**, the two switches work independently and default to on.

- **Auto-recall** includes related memories in suggestions. Turning it off leaves skill hints enabled.
- **Idea prompts** reminds sessions that they can save ideas deliberately with the memory tools.

Use **Suggestion learning** to inspect usage across projects. **Reset all** clears the learned usage after confirmation.
Changing these settings leaves stored memories intact.

## Auto-recall

Recall uses the same hint suggester on prompts and subagent starts
([cli-hooks.md](cli-hooks.md), "The hint-only suggester"). Auto memory adds one
thing to its candidate list: the asking session's own bound memories. There is
no second recall path and no model in it.

```mermaid
flowchart LR
    P[prompt from session S] --> C[createSuggestionCandidateSource]
    SK[skills visible to the project] --> C
    PM[project memories<br/>live, unbound] --> C
    BM[S's own bound memories<br/>listBoundForSession] --> C
    OB[another session's<br/>bound memories] -.->|never| C
    C --> SW{autoRecall on?}
    SW -->|no| D[memory candidates dropped]
    SW -->|yes| SC[scorer: BM25 threshold,<br/>then G5 reorder]
    D --> SC
    SC -->|prompt: top 3 passers| H["possibly related: memory/&lt;id&gt; (&lt;tldr&gt;)"]
```

- **Same line, same rules.** A bound memory is hinted as `memory/<id> (<tldr>)`
  like any other. Prompt hints use the 3.5 BM25 floor. An explicit name bypasses scoring. Each
  pointer is sent once per session until compaction or a clear/compact start
  resets the ledger.
- **Own session only.** A session is reminded of what it learned earlier; other sessions of the project see the memory only after a dream releases its binding, at which point it arrives through the project list.
- **No project needed.** A session outside any project still gets its own bound memories as candidates.
- **Prompt path only.** CLI prompt hints use UserPromptSubmit, or
  Copilot's `userPromptTransformed`; API sessions use `promptContext`.
  Completed tool calls get no hint: a query built from tool JSON and output
  was mostly noise (keys, ids, hashes) that cleared the floor on partial
  matches and cycled through the catalog, so it was dropped.
- **The switch.** `SuggestionService` reads `autoRecall` on every hint. Off means memory candidates, bound or not, are dropped before scoring, so no memory is hinted; skills are still suggested. Switching it back on needs no restart.
