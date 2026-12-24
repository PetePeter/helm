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
} from '../../../src/session/hooks/suggestion-scorer';
import { SuggestionUsageStore, usageTerms } from '../../../src/session/hooks/suggestion-usage-store';

vi.mock('../../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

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

describe('BoostedSuggestionScorer skill signals', () => {
  it('never lets usage alone rescue a skill below the BM25 threshold', async () => {
    const scorer = new BoostedSuggestionScorer(fixedBase({}), { usageBoost: () => 100 });

    expect(await scorer.score('unrelated topic', [skill('oblique')])).toEqual([]);
  });
});

describe('skill hint learning integration', () => {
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
