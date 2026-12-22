import type { SuggestionCandidate } from './suggestion-scorer.js';

export interface SuggestionCandidateDeps {
  /** Skills visible to the project, globals included. */
  listSkills: (projectId: string | null) => Array<{ id: string; name: string; description: string; allProjects?: boolean }>;
}

/** Build the project's visible skill pointers for one prompt or subagent task. */
export function createSuggestionCandidateSource(
  deps: SuggestionCandidateDeps,
): (projectId: string | null, sessionId: string) => SuggestionCandidate[] {
  return (projectId) => deps.listSkills(projectId).map((skill): SuggestionCandidate => ({
    type: 'skill',
    id: skill.id,
    name: skill.name,
    description: skill.description,
    allProjects: skill.allProjects,
  }));
}
