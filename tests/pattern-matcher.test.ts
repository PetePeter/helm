import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PatternMatcher } from '../src/session/pattern-matcher.js';
import type { PatternRule } from '../src/config/loader.js';

// ============================================================================
// Helpers
// ============================================================================

function makeRule(overrides: Partial<PatternRule> = {}): PatternRule {
  return {
    regex: 'rate limit',
    action: 'send-text',
    sequence: 'retry{Enter}',
    cooldownMs: 300_000,
    ...overrides,
  } as PatternRule;
}

function makeWaitRule(overrides: Partial<PatternRule> = {}): PatternRule {
  return {
    regex: 'try again at (\\d{1,2}(?::\\d{2})?(?:am|pm))',
    action: 'wait-until',
    timeGroup: 1,
    onResume: '/resume{Enter}',
    cooldownMs: 300_000,
    ...overrides,
  } as PatternRule;
}

function makeMatcher(rules: PatternRule[] = []) {
  const writes: [string, string][] = [];
  const ptyWrite = vi.fn((sid: string, data: string) => { writes.push([sid, data]); });
  const getPatterns = vi.fn((_cliType: string) => rules);
  const pm = new PatternMatcher(ptyWrite, getPatterns);
  return { pm, ptyWrite, getPatterns, writes };
}

// ============================================================================
// Tests
// ============================================================================

describe('PatternMatcher', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

  describe('send-text', () => {
    it('calls ptyWrite immediately on match', () => {
      const { pm, ptyWrite } = makeMatcher([makeRule()]);
      pm.processOutput('s1', 'claude-code', 'we hit the rate limit now');
      // Sequence 'retry{Enter}' is parsed: text 'retry' + key 'Enter' (\r)
      expect(ptyWrite).toHaveBeenCalledWith('s1', 'retry\r');
    });

    it('respects cooldown — does not fire again within window', () => {
      const { pm, ptyWrite } = makeMatcher([makeRule({ cooldownMs: 5_000 })]);
      pm.processOutput('s1', 'claude-code', 'rate limit');
      pm.processOutput('s1', 'claude-code', 'rate limit again');
      expect(ptyWrite).toHaveBeenCalledTimes(1);
    });

    it('handles invalid regex gracefully', () => {
      const { pm, ptyWrite } = makeMatcher([makeRule({ regex: '[invalid(' })]);
      expect(() => pm.processOutput('s1', 'claude-code', 'test')).not.toThrow();
      expect(ptyWrite).not.toHaveBeenCalled();
    });

    it('strips ANSI escape sequences before matching', () => {
      // Real terminal output wraps text in colour codes — pattern must still match
      const { pm, ptyWrite } = makeMatcher([makeRule()]);
      const ansiDecorated = '\x1b[31mwe hit the rate limit now\x1b[0m';
      pm.processOutput('s1', 'claude-code', ansiDecorated);
      expect(ptyWrite).toHaveBeenCalledWith('s1', 'retry\r');
    });
  });

  describe('wait-until with timeGroup', () => {

    it('fires onResume sequence at scheduled time', () => {
      const { pm, ptyWrite } = makeMatcher([makeWaitRule()]);
      pm.processOutput('s1', 'claude-code', 'try again at 9pm');
      vi.runAllTimers();
      // Sequence 'onResume' is parsed: text '/resume' + key 'Enter' (\r)
      expect(ptyWrite).toHaveBeenCalledWith('s1', '/resume\r');
    });

    it('new schedule replaces existing for same session', () => {
      // Use cooldownMs: 0 so the second processOutput also passes the cooldown check
      const { pm } = makeMatcher([makeWaitRule({ cooldownMs: 0 })]);
      const handler = vi.fn();
      pm.on('schedule-created', handler);
      pm.processOutput('s1', 'claude-code', 'try again at 9pm');
      pm.processOutput('s1', 'claude-code', 'try again at 10pm');
      expect(handler).toHaveBeenCalledTimes(2);
      // Only one pending schedule after both calls
      expect(pm.getPendingSchedule('s1')).not.toBeNull();
    });
  });

  describe('wait-until with waitMs fallback', () => {

    it('skips rule when neither timeGroup match nor waitMs', () => {
      const rule = makeWaitRule({
        regex: 'Usage limit',
        timeGroup: undefined,
        waitMs: undefined,
      });
      const { pm, ptyWrite } = makeMatcher([rule]);
      pm.processOutput('s1', 'claude-code', 'Usage limit reached');
      expect(ptyWrite).not.toHaveBeenCalled();
    });
  });

  describe('removeSession', () => {
    it('cancels pending schedule and clears lastFired', () => {
      const { pm, ptyWrite } = makeMatcher([makeWaitRule()]);
      pm.processOutput('s1', 'claude-code', 'try again at 9pm');
      pm.removeSession('s1');
      vi.runAllTimers();
      expect(ptyWrite).not.toHaveBeenCalled();
      expect(pm.getPendingSchedule('s1')).toBeNull();
    });
  });

  describe('restart action', () => {
    const restartRule = makeRule({ regex: "setting 'isWrapped'", action: 'restart', sequence: undefined, cooldownMs: 60_000 });

    it('restarts once per cooldown window when the crash repeats', () => {
      const { pm } = makeMatcher([restartRule]);
      const restart = vi.fn();
      pm.setRestartHandler(restart);

      pm.processOutput('s1', 'copilot', "setting 'isWrapped'");
      pm.processOutput('s1', 'copilot', "setting 'isWrapped'");
      expect(restart).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(60_000);
      pm.processOutput('s1', 'copilot', "setting 'isWrapped'");
      expect(restart).toHaveBeenCalledTimes(2);
    });
  });
});
