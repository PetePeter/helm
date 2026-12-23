import { describe, expect, it } from 'vitest';
import type { BroadcastResult } from '../src/session/broadcast-service.js';
import { broadcastResultLines, goesToLine, reachedNobody, skippedLine } from '../renderer/broadcast-view.js';

function result(over: Partial<BroadcastResult> = {}): BroadcastResult {
  return { requestId: 'request-0001', sent: [], queued: [], failed: [], skipped: {}, skippedTotal: 0, ...over };
}
const who = (name: string) => ({ sessionId: name, name });

describe('broadcast wording', () => {
  it('counts the sessions it goes to', () => {
    expect(goesToLine(0)).toBe('No sessions to send to');
    expect(goesToLine(1)).toBe('Goes to 1 session');
    expect(goesToLine(5)).toBe('Goes to 5 sessions');
  });

  it('names the skip reasons and leaves the line out when nothing was skipped', () => {
    expect(skippedLine({ frozen: 2, notAiChat: 1 })).toBe('Skipped: 2 frozen, 1 shell');
    expect(skippedLine({ atPrompt: 1 })).toBe('Skipped: 1 waiting for your answer');
    expect(skippedLine({ frozen: 0 })).toBeNull();
    expect(skippedLine({})).toBeNull();
  });

  it('adds up reasons it does not know as "other"', () => {
    const skipped = { somethingNew: 2, frozen: 1, toString: 3 } as Record<string, number>;
    expect(skippedLine(skipped)).toBe('Skipped: 1 frozen, 5 other');
  });

  it('reports each kind of outcome on its own line', () => {
    expect(broadcastResultLines(result({
      sent: [who('a')],
      queued: [{ ...who('b'), reason: 'busy' }, { ...who('c'), reason: 'unconfirmed' }, { ...who('d'), reason: 'sending' }],
    }))).toEqual([
      'Sent to 1 session',
      '1 will see it after their current turn',
      '1 not confirmed',
      '1 still sending',
    ]);
  });

  it('reached nobody only when every session failed for good or none was left', () => {
    const failed = [{ ...who('a'), error: 'gone' }];
    expect(reachedNobody(result({ failed }))).toBe(true);
    expect(reachedNobody(result())).toBe(true);
    expect(reachedNobody(result({ failed, sent: [who('b')] }))).toBe(false);
    for (const reason of ['sending', 'busy', 'unconfirmed'] as const) {
      expect(reachedNobody(result({ failed, queued: [{ ...who('b'), reason }] }))).toBe(false);
    }
  });
});
