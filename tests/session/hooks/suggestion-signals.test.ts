import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Bm25SuggestionScorer,
  BoostedSuggestionScorer,
  SuggestionService,
  type SuggestionCandidate,
  type SuggestionScorer,
  type SuggestionSignalDeps,
} from '../../../src/session/hooks/suggestion-scorer';
import { SuggestionUsageStore, usageTerms } from '../../../src/session/hooks/suggestion-usage-store';

vi.mock('../../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { logger } from '../../../src/utils/logger.js';

const MIN_SCORE = 3.5;

function fixedBase(scores: Record<string, number>): SuggestionScorer {
  return {
    async score(_prompt, candidates) {
      return candidates
        .map((candidate) => ({ ...candidate, score: scores[candidate.id] ?? 0 }))
        .filter((item) => item.score >= MIN_SCORE);
    },
  };
}

function skill(id: string, extra: Partial<SuggestionCandidate> = {}): SuggestionCandidate {
  return { type: 'skill', id, name: `Skill ${id}`, description: `A skill called ${id}.`, ...extra };
}

function emptyDeps(): SuggestionSignalDeps {
  return { usageBoost: () => 0 };
}

describe('BoostedSuggestionScorer skill signals', () => {
  it('keeps the existing scope and usage score for a passing skill', async () => {
    const candidate = skill('scoped', { allProjects: false });
    const scorer = new BoostedSuggestionScorer(
      fixedBase({ scoped: 4.0 }),
      { usageBoost: (key) => key === 'skill/scoped' ? 0.5 : 0 },
    );

    const ranked = await scorer.score('matching topic', [candidate], { projectId: 'project-a' });

    expect(ranked).toEqual([{ type: 'skill', id: 'scoped', name: 'Skill scoped', score: 5.25 }]);
  });

  it('uses suggestion learning only for the project supplied by the service', async () => {
    const alpha = skill('alpha');
    const zulu = skill('zulu');
    const scorer = new BoostedSuggestionScorer(
      fixedBase({ alpha: 3.6, zulu: 3.6 }),
      {
        usageBoost: (key, terms, projectId) =>
          projectId === 'project-a' && key === 'skill/zulu' && terms.length > 0 ? 0.5 : 0,
      },
    );

    const inA = await scorer.score('shared topic', [zulu, alpha], { projectId: 'project-a' });
    const inB = await scorer.score('shared topic', [zulu, alpha], { projectId: 'project-b' });

    expect(inA[0]?.id).toBe('zulu');
    expect(inB.map((item) => item.id)).toEqual(['alpha', 'zulu']);
  });

  it('never lets usage alone rescue a skill below the BM25 threshold', async () => {
    const scorer = new BoostedSuggestionScorer(fixedBase({}), { usageBoost: () => 100 });

    expect(await scorer.score('unrelated topic', [skill('oblique')])).toEqual([]);
  });

  it('keeps the log explainable with only live skill signals', async () => {
    const scorer = new BoostedSuggestionScorer(
      fixedBase({ scoped: 4.0 }),
      { usageBoost: () => 0.25 },
    );

    await scorer.score('matching topic', [skill('scoped', { allProjects: false })], { projectId: 'project-a' });
    const line = vi.mocked(logger.debug).mock.calls.map((call) => String(call[0]))
      .find((text) => text.includes('skill/scoped'));

    expect(line).toBeDefined();
    for (const field of ['base=', 'scope=', 'usage=', 'final=']) expect(line).toContain(field);
    expect(line).not.toContain('adjacency=');
    expect(line).not.toContain('recency=');
  });
});

describe('skill hint learning integration', () => {
  it('keeps zero-signal ranking identical to bare BM25', async () => {
    const prompt = 'turn these notes into a knowledge graph';
    const candidates: SuggestionCandidate[] = [
      { type: 'skill', id: 'graphify', name: 'graphify', description: 'Knowledge graph from notes. Trigger: /graphify' },
      { type: 'skill', id: 'release-notes', name: 'Release Notes', description: 'Draft notes from merged changes.' },
    ];

    const bare = await new Bm25SuggestionScorer().score(prompt, candidates);
    const boosted = await new BoostedSuggestionScorer(new Bm25SuggestionScorer(), emptyDeps()).score(prompt, candidates);

    expect(boosted).toEqual(bare);
  });

  it('records a fetched skill without changing what the next session can receive', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'p3014-suggestion-signal-'));
    const store = new SuggestionUsageStore({ configDir });
    const twins: SuggestionCandidate[] = [
      { type: 'skill', id: 'alpha-tool', name: 'Twin Tool', description: 'Run the twin tool.' },
      { type: 'skill', id: 'zulu-tool', name: 'Twin Tool', description: 'Run the twin tool.' },
    ];
    const service = new SuggestionService({
      getCandidates: () => twins,
      scorer: new BoostedSuggestionScorer(new Bm25SuggestionScorer(), {
        usageBoost: (key, terms, projectId) => store.boostFor(key, terms, projectId),
      }),
      onSuggested: (sessionId, keys, terms, projectId) => store.noteSuggestion(sessionId, keys, terms, projectId),
    }, { topK: 2 });
    const prompt = 'please run the twin tool';

    try {
      const before = await service.suggest('s1', prompt, 'project-a');
      expect(before).toBe('possibly related: skill/alpha-tool (Twin Tool), skill/zulu-tool (Twin Tool)');
      store.recordFetch('s1', 'skill/zulu-tool', 'project-a');
      expect(store.boostFor('skill/zulu-tool', usageTerms(prompt), 'project-a')).toBeGreaterThan(0);
      expect(store.boostFor('skill/alpha-tool', usageTerms(prompt), 'project-a')).toBe(0);
      expect(await service.suggest('s2', prompt, 'project-a')).toBe(before);
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
