/**
 * SuggestionUsageStore — G5's usage-feedback persistence.
 *
 * Binding decisions under test (plan P-0786 + orchestrator review 2026-09-20):
 * - Records ITEM IDS and TERM CO-OCCURRENCE only, never prompt text. The file
 *   is asserted never to contain the prompt sentence.
 * - Lives under the caller-provided config dir, never the repo (invariant 4).
 * - Correlates a fetch with a recent suggestion for the same session within a
 *   window; anything else is not evidence and records no weight.
 * - Resettable; a fresh store degrades to zero signal.
 */

import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SuggestionUsageStore, summarizeSuggestionUsage, usageTerms } from '../../../src/session/hooks/suggestion-usage-store';

function freshDir(): string {
  return join(tmpdir(), `g5-store-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

const PROMPT = 'the secret pineapple passphrase rules for deploy';
const PROJECT = 'project-a';

function learnedStore(configDir: string, nowMs: number): SuggestionUsageStore {
  const store = new SuggestionUsageStore({ configDir, now: () => nowMs });
  store.noteSuggestion('s1', ['skill/deploy-check', 'memory/stall'], usageTerms(PROMPT), PROJECT);
  store.recordFetch('s1', 'skill/deploy-check', PROJECT);
  return store;
}

describe('retained memory hint usage', () => {
  it('loads old memory rows, preserves them on a normal save, and resets usage', () => {
    const dir = freshDir();
    const file = join(dir, 'suggestion-usage.json');
    const oldWeight = { salvage: 3, cache: 2 };

    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify({
        version: 2,
        projects: {
          'project-a': {
            weights: { 'memory/old-note': oldWeight },
            recent: [{ at: 100, key: 'memory/old-note' }],
          },
        },
        legacy: { weights: {}, recent: [] },
        hits: { 'memory/old-note': { sent: 2, fetched: 1 } },
      }), 'utf8');

      const store = new SuggestionUsageStore({ configDir: dir });
      expect(store.snapshot().projects['project-a']?.weights['memory/old-note']).toEqual(oldWeight);
      store.noteSuggestion('s1', ['skill/guide'], ['guide'], 'project-a');

      const saved = JSON.parse(readFileSync(file, 'utf8'));
      expect(saved.projects['project-a'].weights['memory/old-note']).toEqual(oldWeight);
      expect(saved.projects['project-a'].recent).toContainEqual({ at: 100, key: 'memory/old-note' });
      expect(saved.hits['memory/old-note']).toEqual({ sent: 2, fetched: 1 });

      store.reset();
      expect(existsSync(file)).toBe(false);
      expect(store.snapshot()).toMatchObject({ projects: {}, legacy: { weights: {}, recent: [] }, hits: {} });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('SuggestionUsageStore', () => {
  it('stores ids and terms but never prompt text', () => {
    const dir = freshDir();
    learnedStore(dir, Date.now());
    const raw = readFileSync(join(dir, 'suggestion-usage.json'), 'utf8');
    expect(raw).toContain('skill/deploy-check');
    expect(raw).toContain('pineapple'); // a term is sanctioned co-occurrence
    expect(raw).not.toContain('secret pineapple'); // the sentence is not
    expect(raw).not.toContain('passphrase rules');
  });

  it('a fetch outside the correlation window records no weight', () => {
    const dir = freshDir();
    let clock = Date.parse('2026-09-20T00:00:00Z');
    const store = new SuggestionUsageStore({ configDir: dir, now: () => clock });
    store.noteSuggestion('s1', ['skill/deploy-check'], usageTerms(PROMPT), PROJECT);
    store.recordFetch('s1', 'skill/deploy-check', PROJECT); // inside the window
    expect(store.boostFor('skill/deploy-check', usageTerms(PROMPT), PROJECT)).toBeGreaterThan(0);

    store.noteSuggestion('s2', ['memory/stall'], usageTerms(PROMPT), PROJECT);
    clock += 20 * 60 * 1000; // past the 15-minute window
    store.recordFetch('s2', 'memory/stall', PROJECT);
    expect(store.boostFor('memory/stall', usageTerms(PROMPT), PROJECT)).toBe(0);
  });

  it('isolates learned feedback to the project that produced the suggestion', () => {
    const store = new SuggestionUsageStore({ configDir: freshDir() });
    store.noteSuggestion('s1', ['memory/stall'], usageTerms(PROMPT), 'project-a');
    store.recordFetch('s1', 'memory/stall', 'project-a');
    expect(store.boostFor('memory/stall', usageTerms(PROMPT), 'project-a')).toBeGreaterThan(0);
    expect(store.boostFor('memory/stall', usageTerms(PROMPT), 'project-b')).toBe(0);
    expect(store.boostFor('memory/stall', usageTerms(PROMPT), null)).toBe(0);

    store.noteSuggestion('s2', ['memory/stall'], usageTerms(PROMPT), 'project-a');
    store.recordFetch('s2', 'memory/stall', 'project-b');
    expect(store.boostFor('memory/stall', usageTerms(PROMPT), 'project-b')).toBe(0);

    store.noteSuggestion('s3', ['memory/stall'], usageTerms(PROMPT), null);
    store.recordFetch('s3', 'memory/stall', 'project-a');
    expect(store.boostFor('memory/stall', usageTerms(PROMPT), 'project-a')).toBe(usageTerms(PROMPT).length);
  });

  it('migrates global version-1 learning to visible legacy data without scoring it', () => {
    const dir = freshDir();
    const path = join(dir, 'suggestion-usage.json');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1, weights: { 'skill/old': { deploy: 4 } }, recent: [{ at: 1, key: 'skill/old' }] }));
    const store = new SuggestionUsageStore({ configDir: dir });
    expect(store.boostFor('skill/old', ['deploy'], 'project-a')).toBe(0);
    const summary = summarizeSuggestionUsage(store.snapshot());
    expect(summary.items[0]).toMatchObject({ key: 'skill/old', weight: 4, projects: [{ id: 'unattributed-legacy', name: 'Unattributed legacy', weight: 4 }] });
    expect(summary.items[0]?.name).toBe('skill/old');
    expect(summary.items[0]?.recent).toEqual([1]);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ version: 2, legacy: { weights: { 'skill/old': { deploy: 4 } } } });
  });

  describe('hit rate', () => {
    it('counts every item sent, and a fetch once per suggestion, and reports the rate', () => {
      const dir = freshDir();
      const store = new SuggestionUsageStore({ configDir: dir });
      store.noteSuggestion('s1', ['skill/deploy-check', 'memory/stall'], usageTerms(PROMPT), PROJECT);
      store.recordFetch('s1', 'skill/deploy-check', PROJECT);
      store.recordFetch('s1', 'skill/deploy-check', PROJECT); // a re-read is not a second hit
      store.recordFetch('s1', 'skill/never-sent', PROJECT);
      store.noteSuggestion('s2', ['skill/deploy-check'], usageTerms(PROMPT), PROJECT);

      const summary = summarizeSuggestionUsage(new SuggestionUsageStore({ configDir: dir }).snapshot(), [], (key) => ({ name: `Live: ${key}` }));
      expect(summary).toMatchObject({ sent: 3, fetched: 1, hitRate: 1 / 3 });
      expect(summary.hits).toEqual([
        { key: 'skill/deploy-check', name: 'Live: skill/deploy-check', sent: 2, fetched: 1, hitRate: 0.5 },
        { key: 'memory/stall', name: 'Live: memory/stall', sent: 1, fetched: 0, hitRate: 0 },
      ]);
    });

    it('a later suggestion does not hide an earlier one from its fetch', () => {
      const store = new SuggestionUsageStore({ configDir: freshDir() });
      store.noteSuggestion('s1', ['skill/deploy-check'], usageTerms(PROMPT), PROJECT);
      store.noteSuggestion('s1', ['memory/stall'], ['stall'], PROJECT);
      store.recordFetch('s1', 'skill/deploy-check', PROJECT);
      expect(store.boostFor('skill/deploy-check', usageTerms(PROMPT), PROJECT)).toBe(usageTerms(PROMPT).length);
      expect(summarizeSuggestionUsage(store.snapshot()).fetched).toBe(1);
    });
  });
});
