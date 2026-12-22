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

describe('usageTerms', () => {
  it('keeps content words, drops stopwords and single characters', () => {
    expect(usageTerms(PROMPT)).toEqual(['secret', 'pineapple', 'passphrase', 'rules', 'deploy']);
    expect(usageTerms('How do I make this faster?')).toEqual(['faster']);
  });
});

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

  it('keeps a memory-only legacy file resettable without resolved memory bodies', () => {
    const dir = freshDir();
    const file = join(dir, 'suggestion-usage.json');

    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify({
        version: 2,
        projects: {
          'project-a': {
            weights: { 'memory/old-note': { legacy: 2 } },
            recent: [{ at: 100, key: 'memory/old-note' }],
          },
        },
        legacy: { weights: {}, recent: [] },
        hits: { 'memory/old-note': { sent: 1, fetched: 1 } },
      }), 'utf8');

      const store = new SuggestionUsageStore({ configDir: dir });
      const summary = summarizeSuggestionUsage(store.snapshot(), [], () => null);
      expect(summary.items).toMatchObject([{ type: 'memory', key: 'memory/old-note', name: 'memory/old-note' }]);
      expect(summary.items).toHaveLength(1);

      store.reset();
      expect(existsSync(file)).toBe(false);
      expect(store.isEmpty()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('SuggestionUsageStore', () => {
  it('round-trips learned weights through disk', () => {
    const dir = freshDir();
    const at = Date.parse('2026-09-20T00:00:00Z');
    learnedStore(dir, at);
    // A NEW instance over the same config dir reads the same weights.
    const reloaded = new SuggestionUsageStore({ configDir: dir });
    expect(reloaded.boostFor('skill/deploy-check', usageTerms(PROMPT), PROJECT)).toBeGreaterThan(0);
    expect(existsSync(join(dir, 'suggestion-usage.json'))).toBe(true);
  });

  it('stores ids and terms but never prompt text', () => {
    const dir = freshDir();
    learnedStore(dir, Date.now());
    const raw = readFileSync(join(dir, 'suggestion-usage.json'), 'utf8');
    expect(raw).toContain('skill/deploy-check');
    expect(raw).toContain('pineapple'); // a term is sanctioned co-occurrence
    expect(raw).not.toContain('secret pineapple'); // the sentence is not
    expect(raw).not.toContain('passphrase rules');
  });

  it('resets to an empty store and removes the file', () => {
    const dir = freshDir();
    const store = learnedStore(dir, Date.now());
    store.reset();
    expect(store.isEmpty()).toBe(true);
    expect(store.boostFor('skill/deploy-check', usageTerms(PROMPT))).toBe(0);
    const reloaded = new SuggestionUsageStore({ configDir: dir });
    expect(reloaded.isEmpty()).toBe(true);
    expect(existsSync(join(dir, 'suggestion-usage.json'))).toBe(false);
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

  it('a fetch of an item that was never suggested records no weight', () => {
    const dir = freshDir();
    const store = new SuggestionUsageStore({ configDir: dir });
    store.noteSuggestion('s1', ['skill/deploy-check'], usageTerms(PROMPT), PROJECT);
    store.recordFetch('s1', 'skill/pdf-extract', PROJECT);
    expect(store.boostFor('skill/pdf-extract', usageTerms(PROMPT), PROJECT)).toBe(0);
    expect(store.snapshot().projects[PROJECT]).toBeUndefined();
  });

  it('a fetch after the session ended records no weight', () => {
    const dir = freshDir();
    const store = new SuggestionUsageStore({ configDir: dir });
    store.noteSuggestion('s1', ['skill/deploy-check'], usageTerms(PROMPT), PROJECT);
    store.forgetSession('s1');
    store.recordFetch('s1', 'skill/deploy-check', PROJECT);
    expect(store.boostFor('skill/deploy-check', usageTerms(PROMPT), PROJECT)).toBe(0);
  });

  it('repeated fetches accumulate weight, capped per co-occurrence later at scoring', () => {
    const dir = freshDir();
    const store = new SuggestionUsageStore({ configDir: dir });
    store.noteSuggestion('s1', ['skill/deploy-check'], usageTerms(PROMPT), PROJECT);
    store.recordFetch('s1', 'skill/deploy-check', PROJECT);
    store.recordFetch('s1', 'skill/deploy-check', PROJECT);
    expect(store.boostFor('skill/deploy-check', usageTerms(PROMPT), PROJECT)).toBe(2 * usageTerms(PROMPT).length);
  });

  it('the recent log is bounded and records learning events, newest last', () => {
    const dir = freshDir();
    const at = Date.parse('2026-09-20T00:00:00Z');
    const store = new SuggestionUsageStore({ configDir: dir, now: () => at, maxRecent: 3 });
    for (let i = 0; i < 5; i++) {
      store.noteSuggestion(`s${i}`, ['skill/k'], ['term'], PROJECT);
      store.recordFetch(`s${i}`, 'skill/k', PROJECT);
    }
    const recent = store.snapshot().projects[PROJECT]?.recent ?? [];
    expect(recent).toHaveLength(3);
    expect(recent.map((entry) => entry.at)).toEqual([at, at, at]);
    expect(recent.every((entry) => entry.key === 'skill/k')).toBe(true);
  });

  it('an empty store is empty and boosts nothing', () => {
    const store = new SuggestionUsageStore({ configDir: freshDir() });
    expect(store.isEmpty()).toBe(true);
    expect(store.boostFor('skill/anything', ['word'], PROJECT)).toBe(0);
    // And nothing is written until something is actually learned.
    expect(existsSync(join(store.filePath))).toBe(false);
    rmSync(store.filePath, { force: true });
  });

  it('the pane summary ranks items by weight and shows their top terms', () => {
    const dir = freshDir();
    const store = new SuggestionUsageStore({ configDir: dir });
    store.noteSuggestion('s1', ['skill/deploy-check', 'skill/pdf-extract'], ['deploy', 'checklist', 'pdf'], PROJECT);
    store.recordFetch('s1', 'skill/deploy-check', PROJECT);
    store.recordFetch('s1', 'skill/deploy-check', PROJECT);
    store.recordFetch('s1', 'skill/pdf-extract', PROJECT);
    const summary = summarizeSuggestionUsage(store.snapshot(), [{ id: PROJECT, name: 'Gamepad CLI Hub' }], (key) => ({ name: `Live: ${key}`, body: `Body of ${key}` }));
    expect(summary.items).toHaveLength(2);
    expect(summary.items[0]?.key).toBe('skill/deploy-check');
    expect(summary.items[0]?.weight).toBe(2 * 3);
    // 'deploy' and 'checklist' tie at 2 — ties break alphabetically.
    expect(summary.items[0]?.topTerms[0]).toEqual({ term: 'checklist', count: 2 });
    expect(summary.items[0]?.recent).toHaveLength(2);
    expect(summary.items[0]?.name).toBe('Live: skill/deploy-check');
    expect(summary.items[0]?.body).toBe('Body of skill/deploy-check');
    expect(summary.projects).toContainEqual({ id: PROJECT, name: 'Gamepad CLI Hub', items: 2, totalWeight: 9 });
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

  it('lists an item learnt in several projects once, with every project and merged terms', () => {
    const store = new SuggestionUsageStore({ configDir: freshDir() });
    store.noteSuggestion('s1', ['skill/coding'], ['tdd'], 'project-a');
    store.recordFetch('s1', 'skill/coding', 'project-a');
    store.noteSuggestion('s2', ['skill/coding'], ['tdd', 'fakes'], 'project-b');
    store.recordFetch('s2', 'skill/coding', 'project-b');
    const summary = summarizeSuggestionUsage(store.snapshot(), [{ id: 'project-a', name: 'Alpha' }, { id: 'project-b', name: 'Beta' }]);
    expect(summary.items).toHaveLength(1);
    expect(summary.items[0]).toMatchObject({ id: 'skill/coding', key: 'skill/coding', weight: 3 });
    expect(summary.items[0]?.projects).toEqual([
      { id: 'project-b', name: 'Beta', weight: 2 },
      { id: 'project-a', name: 'Alpha', weight: 1 },
    ]);
    expect(summary.items[0]?.topTerms[0]).toEqual({ term: 'tdd', count: 2 });
    expect(summary.items[0]?.recent).toHaveLength(2);
    // Per-project stats still count the item in each project it was learnt in.
    expect(summary.projects.map(({ id, items }) => [id, items])).toEqual([['project-a', 1], ['project-b', 1]]);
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

    it('counts hits outside any project without learning terms there', () => {
      const store = new SuggestionUsageStore({ configDir: freshDir() });
      store.noteSuggestion('s1', ['skill/deploy-check'], usageTerms(PROMPT), null);
      store.recordFetch('s1', 'skill/deploy-check', null);
      const summary = summarizeSuggestionUsage(store.snapshot());
      expect(summary).toMatchObject({ sent: 1, fetched: 1, hitRate: 1, items: [] });
    });

    it('a fetch outside the window is a miss; reset clears the counters', () => {
      const dir = freshDir();
      let clock = Date.parse('2026-09-20T00:00:00Z');
      const store = new SuggestionUsageStore({ configDir: dir, now: () => clock });
      store.noteSuggestion('s1', ['skill/deploy-check'], usageTerms(PROMPT), PROJECT);
      clock += 20 * 60 * 1000;
      store.recordFetch('s1', 'skill/deploy-check', PROJECT);
      expect(summarizeSuggestionUsage(store.snapshot())).toMatchObject({ sent: 1, fetched: 0, hitRate: 0 });
      store.reset();
      expect(summarizeSuggestionUsage(store.snapshot())).toMatchObject({ sent: 0, fetched: 0, hitRate: null, hits: [] });
    });

    it('a store written before counters existed loads with no hit data', () => {
      const dir = freshDir();
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'suggestion-usage.json'), JSON.stringify({ version: 2, projects: {}, legacy: { weights: {}, recent: [] } }));
      expect(summarizeSuggestionUsage(new SuggestionUsageStore({ configDir: dir }).snapshot())).toMatchObject({ sent: 0, hitRate: null, hits: [] });
    });
  });
});
