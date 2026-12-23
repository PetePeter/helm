import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { SkillAnalyticsManager } from '../src/session/skill-analytics-manager.js';

let tempDir = '';

function makeManager(): SkillAnalyticsManager {
  tempDir = mkdtempSync(join(tmpdir(), 'helm-skill-analytics-'));
  return new SkillAnalyticsManager(join(tempDir, 'skill-analytics.json'));
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = '';
});

describe('SkillAnalyticsManager', () => {

  it('stores reviews with cli attribution and computes averages', () => {
    const manager = makeManager();

    manager.addReview('skill-1', {
      stars: 5,
      summary: 'Useful framing',
      cliName: 'Claude Code',
      cliType: 'claude-code',
      timestamp: '2026-05-18T01:00:00.000Z',
    });
    manager.addReview('skill-1', {
      stars: 3,
      summary: 'Could be shorter',
      improvement: 'Tighten examples',
      cliName: 'Codex',
      cliType: 'codex',
      timestamp: '2026-05-18T02:00:00.000Z',
    });

    expect(manager.getStats('skill-1')).toEqual({
      useCount: 0,
      avgRating: 4,
      reviewCount: 2,
      reviews: [
        {
          stars: 5,
          summary: 'Useful framing',
          cliName: 'Claude Code',
          cliType: 'claude-code',
          timestamp: '2026-05-18T01:00:00.000Z',
        },
        {
          stars: 3,
          summary: 'Could be shorter',
          improvement: 'Tighten examples',
          cliName: 'Codex',
          cliType: 'codex',
          timestamp: '2026-05-18T02:00:00.000Z',
        },
      ],
    });
  });

  it('clears reviews and resets counts independently', () => {
    const manager = makeManager();
    manager.incrementUseCount('skill-1');
    manager.incrementUseCount('skill-2');
    manager.addReview('skill-1', {
      stars: 4,
      summary: 'Helpful',
      cliName: 'Codex',
      cliType: 'codex',
      timestamp: '2026-05-18T01:00:00.000Z',
    });

    manager.clearReviews('skill-1');
    expect(manager.getStats('skill-1').reviewCount).toBe(0);
    expect(manager.getStats('skill-1').useCount).toBe(1);

    manager.resetUseCount('skill-1');
    expect(manager.getStats('skill-1').useCount).toBe(0);
    expect(manager.getStats('skill-2').useCount).toBe(1);

    manager.resetAllCounts();
    expect(manager.getStats('skill-2').useCount).toBe(0);
  });
});
