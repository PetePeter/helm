/**
 * Static data for the agent plan management guide.
 * Extracted from session-info-guide.ts to keep that file under 100 lines.
 */

/** Required sections in a Helm plan description for proper planning discipline. */
export const REQUIRED_PLAN_DESCRIPTION_SECTIONS = [
  'Problem Statement',
  'User POV',
  'Done Statement',
  'Files / Classes Affected',
  'TDD Suggestions',
  'Acceptance Criteria',
];

export function buildAgentPlanGuide(): string {
  return `\
[plan_identifier_semantics]
note_1 = "Values like P-0035 are Helm human-readable plan IDs. MCP plan tools accept either the canonical UUID or the P-id."
note_2 = "After P-9999, new plans continue as P-10000, P-10001, and so on."

[when_to_create_plan]
rule_1 = "Follow-up work that should survive this session or be handled later."
rule_2 = "Blockers that need user input, investigation, or another agent."
rule_3 = "For new questions: create separate plan, don't overwrite original."

[required_description_sections]
sections = "${REQUIRED_PLAN_DESCRIPTION_SECTIONS.join(', ')}"

[question_plan_workflow]
step_1 = "Title starts with \\"QUESTION:\\". First lines contain the concrete question."
step_2 = "Call plan_nextplan_link from question plan to blocked plan."

[implementation_workflow]
step_1 = "Before claiming or implementing a plan, call plan_get."
step_2 = "Use the sequence mission as the shared objective and sequence membership to understand related work."
step_3 = "Review the ordered members from plan_get or plan_summary. The first member leads; session_plan_claim joins without replacing anyone."
step_4 = "Any member's edit can start coding work, but only the lead's Stop moves a coding plan to review."
step_5 = "After another member completes the plan, each remaining member gets one completion notice at its next hook."

[plan_attachment_guide]
rule_1 = "Use plan_attachment_add with a local filePath to attach durable supporting artifacts such as screenshots, JSON payloads, logs, or generated reports. The caller owns the source file; Helm reads/copies it and never deletes or modifies it."
rule_2 = "Use plan_attachment_list for metadata first, then plan_attachment_get only when you need the actual file content. Read the returned tempPath and delete it promptly; Helm only reaps stale temp files as a backstop."

[sequence_guide]
rule_1 = "Sequences group related plans into lanes."
rule_2 = "When editing a sequence, re-read first and pass expectedUpdatedAt to avoid overwriting another agent."

[completion_notes]
note = "Document changed behavior, files, tests, and remaining risk. Make notes useful without chat history."
`;
}
