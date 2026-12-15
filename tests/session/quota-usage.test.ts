import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { SessionInfo } from '../../src/types/session.js';
import {
  isClaudeSubscriptionQuotaEnvironment,
  parseClaudeStatuslineQuota,
  quotaUsageLevel,
  type SessionQuotaUsageSnapshot,
} from '../../src/session/quota-usage.js';
import { SessionQuotaUsageTracker } from '../../src/session/session-quota-usage-tracker.js';
import { QuotaLedger, type QuotaAccountRef } from '../../src/session/quota-ledger.js';

const FIVE_HOURS = 5 * 60 * 60_000;
const WEEK = 7 * 24 * 60 * 60_000;

function statusline(now: number, fiveHour = 72, weekly = 41) {
  return {
    rate_limits: {
      five_hour: { used_percentage: fiveHour, resets_at: new Date(now + FIVE_HOURS).toISOString() },
      seven_day: { used_percentage: weekly, resets_at: new Date(now + WEEK).toISOString() },
    },
  };
}

describe('parseClaudeStatuslineQuota', () => {
  it('accepts resets_at as Unix epoch seconds, as Claude Code sends it', () => {
    const now = Math.floor(Date.now() / 1000) * 1000;
    const epochSeconds = (ms: number) => ms / 1000;
    expect(parseClaudeStatuslineQuota({ rate_limits: {
      five_hour: { used_percentage: 72, resets_at: epochSeconds(now + FIVE_HOURS) },
      seven_day: { used_percentage: 41, resets_at: epochSeconds(now + WEEK) },
    } }, now)).toEqual({
      fiveHour: { usedPercent: 72, resetsAtEpochMs: now + FIVE_HOURS },
      weekly: { usedPercent: 41, resetsAtEpochMs: now + WEEK },
      measuredAtEpochMs: now,
    });
  });

  it('accepts only a fresh complete five-hour and weekly snapshot', () => {
    const now = Date.now();
    expect(parseClaudeStatuslineQuota(statusline(now), now)).toEqual({
      fiveHour: { usedPercent: 72, resetsAtEpochMs: now + FIVE_HOURS },
      weekly: { usedPercent: 41, resetsAtEpochMs: now + WEEK },
      measuredAtEpochMs: now,
    });
  });

  it('hides API usage, partial windows, malformed percentages, and expired resets', () => {
    const now = Date.now();
    expect(parseClaudeStatuslineQuota({}, now)).toBeNull();
    expect(parseClaudeStatuslineQuota({ rate_limits: { five_hour: statusline(now).rate_limits.five_hour } }, now)).toBeNull();
    expect(parseClaudeStatuslineQuota(statusline(now, 101), now)).toBeNull();
    expect(parseClaudeStatuslineQuota({ rate_limits: {
      five_hour: { used_percentage: 20, resets_at: new Date(now - 1).toISOString() },
      seven_day: statusline(now).rate_limits.seven_day,
    } }, now)).toBeNull();
  });

  it('does not treat an API credential or gateway override as a subscription', () => {
    expect(isClaudeSubscriptionQuotaEnvironment({})).toBe(true);
    expect(isClaudeSubscriptionQuotaEnvironment({ ANTHROPIC_API_KEY: 'set' })).toBe(false);
    expect(isClaudeSubscriptionQuotaEnvironment({ ANTHROPIC_BASE_URL: 'https://gateway.invalid' })).toBe(false);
    expect(isClaudeSubscriptionQuotaEnvironment({ CLAUDE_CODE_USE_BEDROCK: '1' })).toBe(false);
  });
});

describe('quotaUsageLevel', () => {
  it('turns amber at 75% consumed and red at 90%', () => {
    expect([74, 75, 89, 90].map(quotaUsageLevel)).toEqual(['ok', 'warn', 'warn', 'hot']);
  });
});

class SessionStore extends EventEmitter {
  readonly sessions = new Map<string, SessionInfo>();

  add(session: SessionInfo): void {
    this.sessions.set(session.id, session);
    this.emit('session:added', session);
  }

  getSession(id: string): SessionInfo | null { return this.sessions.get(id) ?? null; }
  getAllSessions(): SessionInfo[] { return [...this.sessions.values()]; }
  updateSession(id: string, updates: Partial<SessionInfo>): void {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Missing session ${id}`);
    Object.assign(session, updates);
    this.emit('session:updated', session);
  }
}

function session(id: string, cliType = 'claude-main'): SessionInfo {
  return {
    id,
    name: id,
    cliType,
    processId: 1,
  };
}

function snapshot(now = Date.now()): SessionQuotaUsageSnapshot {
  return parseClaudeStatuslineQuota(statusline(now), now)!;
}

/** Claude CLI types resolve to the given scope; everything else has no subscription quota. */
function ledger(scopeOf: (cliType: string) => string | null, now?: () => number): QuotaLedger {
  return new QuotaLedger({
    cliTypes: () => ['claude-main', 'claude-other', 'claude-second', 'claude-api', 'codex-main'],
    revision: () => 0,
    accountOf: (cliType): QuotaAccountRef | null => {
      const scope = scopeOf(cliType);
      return scope ? { scope, provider: 'claude' } : null;
    },
    now,
  });
}

describe('SessionQuotaUsageTracker', () => {
  it('keeps a coarse reading history on the shared snapshot for the burn rate', () => {
    const store = new SessionStore();
    store.add(session('a'));
    let now = Date.now();
    const tracker = new SessionQuotaUsageTracker({ sessionManager: store, ledger: ledger(() => 'one', () => now), now: () => now });
    tracker.start();

    tracker.report('a', snapshot(now));
    now += 60_000;
    tracker.report('a', snapshot(now));
    expect(store.getSession('a')?.quotaUsage?.history).toHaveLength(1);
    now += 10 * 60_000;
    tracker.report('a', snapshot(now));
    expect(store.getSession('a')?.quotaUsage?.history).toHaveLength(2);
    tracker.stop();
  });

  it('fans a complete snapshot across Claude CLI types sharing an account scope', () => {
    const store = new SessionStore();
    store.add(session('a'));
    store.add(session('b'));
    store.add(session('different-type', 'claude-other'));
    store.add(session('other-account', 'claude-second'));
    store.add(session('codex', 'codex-main'));
    const tracker = new SessionQuotaUsageTracker({
      sessionManager: store,
      ledger: ledger(cliType => cliType === 'claude-second' ? 'profile-2' : cliType.startsWith('claude') ? 'profile-1' : null),
    });
    tracker.start();

    expect(tracker.report('a', snapshot())).toBe(true);
    expect(store.getSession('a')?.quotaUsage).toEqual(store.getSession('b')?.quotaUsage);
    expect(store.getSession('different-type')?.quotaUsage).toEqual(store.getSession('a')?.quotaUsage);
    expect(store.getSession('other-account')?.quotaUsage).toBeUndefined();
    expect(store.getSession('codex')?.quotaUsage).toBeUndefined();
    tracker.stop();
  });

  it('shares to later sessions, and a partial snapshot leaves the account reading in place', () => {
    const store = new SessionStore();
    store.add(session('a'));
    const tracker = new SessionQuotaUsageTracker({ sessionManager: store, ledger: ledger(() => 'profile-1') });
    tracker.start();
    tracker.report('a', snapshot());
    store.add(session('later'));
    expect(store.getSession('later')?.quotaUsage).toEqual(store.getSession('a')?.quotaUsage);

    tracker.report('a', null);
    expect(store.getSession('a')?.quotaUsage).not.toBeNull();
    expect(store.getSession('later')?.quotaUsage).toEqual(store.getSession('a')?.quotaUsage);
    tracker.stop();
  });

  it('does not replace a good reading with an expired or malformed one', () => {
    const store = new SessionStore();
    store.add(session('a'));
    const tracker = new SessionQuotaUsageTracker({ sessionManager: store, ledger: ledger(() => 'profile-1') });
    tracker.start();
    tracker.report('a', snapshot());
    const held = store.getSession('a')?.quotaUsage;

    tracker.report('a', snapshot(Date.now() - 6 * 60 * 60_000)); // its 5h window ended long ago
    expect(store.getSession('a')?.quotaUsage).toEqual(held);
    tracker.stop();
  });

  it('clears API-mode rows without clearing another subscription session in the same scope', () => {
    const store = new SessionStore();
    store.add(session('subscription'));
    store.add(session('api-mode', 'claude-api'));
    const tracker = new SessionQuotaUsageTracker({
      sessionManager: store,
      ledger: ledger(cliType => cliType === 'claude-main' ? 'shared-subscription' : null),
    });
    store.getSession('api-mode')!.quotaUsage = snapshot();
    tracker.start();
    tracker.report('subscription', snapshot());

    expect(tracker.clearSession('api-mode')).toBe(true);
    expect(store.getSession('api-mode')?.quotaUsage).toBeNull();
    expect(store.getSession('subscription')?.quotaUsage).not.toBeNull();
    tracker.stop();
  });
});
