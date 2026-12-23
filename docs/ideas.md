# Idea memories

An idea is a project-scoped memory for an odd, unexplained or improvable observation. It starts as a `seed`; a session that picks it up researches it and can grow it into a suggested plan. See [memory.md](memory.md#ideas) for how ideas are captured and kept out of normal recall.

```mermaid
stateDiagram-v2
    [*] --> seed
    seed --> growing: evidence added
    growing --> growing: more evidence added
    growing --> suggested: one linked plan is created
    suggested --> accepted: user accepts suggestion
    suggested --> rejected: user rejects suggestion
```

## Growing an idea

A session reads the idea with `memory_get` and researches it without changing code. Useful evidence, likely cost and risks are appended to that same idea with `memory_update` and stage `growing`. A content change advances `lastExpandedAt` automatically.

For an idea worth pursuing, make one `plan_create` call with `status: "suggested"` and the idea's `sourceIdeaId`. Include these sections in the plan description:

- Problem Statement
- User POV
- Done Statement
- Files / Classes Affected
- TDD Suggestions
- Acceptance Criteria

The suggested-plan service writes the linked plan, then moves the idea to `suggested`. If a run stops after the plan is written, retrying `plan_create` returns that live suggestion and repairs the idea stage. The same idea cannot create a second live suggestion.

## User triage

The Suggestions queue owns the terminal decision. Accepting a linked suggestion moves the idea to `accepted` and makes the plan eligible for normal planning. Rejecting it moves the idea to `rejected` and removes the suggestion. Both stages are terminal; rejected ideas are also protected against similar new ideas.

## Watching ideas

The Memories window has a kind filter beside Regex: **Ideas** lists only idea memories, each row labelled with its stage (`idea · growing`); **Memories** lists the ordinary ones.
