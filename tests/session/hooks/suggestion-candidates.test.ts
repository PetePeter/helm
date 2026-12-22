import { describe, expect, it } from 'vitest';
import { createSuggestionCandidateSource } from '../../../src/session/hooks/suggestion-candidates';
import { Bm25SuggestionScorer, SuggestionService } from '../../../src/session/hooks/suggestion-scorer';

const SKILLS = [
  {
    id: 'graphify',
    name: 'graphify',
    description: 'Turn inputs into a clustered knowledge graph. Trigger: /graphify',
    allProjects: true,
  },
  {
    id: 'release-notes',
    name: 'Release Notes',
    description: 'Draft notes from merged changes.',
    allProjects: true,
  },
];

describe('suggestion candidates', () => {
  it('builds hints from project-visible skills only', async () => {
    const source = createSuggestionCandidateSource({
      listSkills: (projectId) => projectId === 'project-a' ? SKILLS : [],
    });
    const service = new SuggestionService({ getCandidates: source, scorer: new Bm25SuggestionScorer() });

    expect(source('project-a', 'session-a')).toEqual([
      {
        type: 'skill', id: 'graphify', name: 'graphify',
        description: 'Turn inputs into a clustered knowledge graph. Trigger: /graphify', allProjects: true,
      },
      {
        type: 'skill', id: 'release-notes', name: 'Release Notes',
        description: 'Draft notes from merged changes.', allProjects: true,
      },
    ]);
    expect(await service.suggest('session-a', 'graphify these project notes', 'project-a'))
      .toBe('possibly related: skill/graphify');
  });

  it('has no candidate when the project has no visible skills', async () => {
    const source = createSuggestionCandidateSource({ listSkills: () => [] });
    const service = new SuggestionService({ getCandidates: source });

    expect(await service.suggest('session-a', 'graphify these project notes', 'project-b')).toBeNull();
  });
});
