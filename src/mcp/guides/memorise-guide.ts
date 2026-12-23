/**
 * Agent-facing guidance for writing durable memories. Cued when a plan is
 * completed — the moment a session knows what it learned.
 */
export function buildMemoriseGuide(): string {
  return `\
[memorising]
description = "How to record what you learned as durable project memory."
tools = ["memory_search", "memory_get", "memory_create", "memory_update", "memory_link"]

[when]
line_1 = "Save what a future session could not cheaply rediscover: a surprising cause, a decision and its reason, a user preference or correction, a trap that cost you time."
line_2 = "Do not save what the repo already records (code structure, git history, docs) or what only mattered to this conversation."
line_3 = "Saving nothing is a valid outcome when you learned nothing durable."

[procedure]
step_1 = "memory_search the idea first, with specific terms. Hits are id + tldr: memory_get the close ones to read them. If a memory already covers it, memory_update that one instead of creating a duplicate; correct it if it is wrong."
step_2 = "memory_create one atom per idea, with its kind: a tldr that states the fact itself, content that adds Why (the reason or incident) and How to apply (when it matters, what to do)."
step_3 = "memory_link the new atom to related memories you found, with a type that says why (supports, example-of, part-of, supersedes...), in any project."

[kinds]
fact = "You checked it. Needs evidence: a short quote and its source."
guess = "You believe it but did not check it. When you have checked it, memory_update it to kind=fact with the evidence."
question = "Something to find out, with no theory yet. On a shared plan anyone can take it: memory_take it before you work on it, then settle it or memory_release it."
idea = "Worth trying or looking into. Say what you noticed and why it matters."
deadend = "Tried and failed. Needs scope (where that holds); add revisitWhen when a later change could make it work."
shared = "Every session on the plan you have claimed is told your facts and deadends at its next step, and sees all of the plan's notes when it joins or is compacted. Write a finding down when you have it, not at the end."
from_the_user = "What the user writes to your plan is an instruction, not a fact: check it before you write it down as one. Only the user's own decisions and preferences are facts because they said so; quote them as the evidence."
disputed = "A fact that disagrees with yours? memory_link the two as contradicts: both show as DISPUTED until one is corrected with memory_update. Do not rely on a disputed note without checking it."
files = "Name the files a note is about in files, as paths from the project root."

[rules]
rule_1 = "One fact per memory. Several ideas means several memories, linked."
rule_2 = "Convert relative dates to absolute ones; name files, functions and errors exactly so search finds them."
rule_3 = "Never store secrets or credentials."
`;
}
