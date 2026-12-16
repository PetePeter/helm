import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionInfo } from '../../src/types/session.js';
import { QuotaLedger, type QuotaAccountRef } from '../../src/session/quota-ledger.js';
import { createQuotaSnapshotStore, type QuotaSnapshotStore, type StoredQuotaReading } from '../../src/session/quota-snapshot-persistence.js';
import { SessionQuotaUsageTracker } from '../../src/session/session-quota-usage-tracker.js';
import { describeQuotaUsage, SESSION_QUOTA_USAGE_MAX_AGE_MS, type SessionQuotaUsageSnapshot } from '../../src/session/quota-usage.js';
import { quotaScope } from '../../src/session/quota-scope.js';

vi.mock('../../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 16, 10, 0, 0);

function reading(measuredAtEpochMs: number, over: { five?: number; week?: number; fiveResetsAt?: number; weekResetsAt?: number } = {}): SessionQuotaUsageSnapshot {
  return {
    fiveHour: { usedPercent: over.five ?? 40, resetsAtEpochMs: over.fiveResetsAt ?? measuredAtEpochMs + 3 * HOUR },
    weekly: { usedPercent: over.week ?? 60, resetsAtEpochMs: over.weekResetsAt ?? measuredAtEpochMs + 48 * HOUR },
    measuredAtEpochMs,
  };
}

/** Two Claude types on one subscription, one on another account, one Codex. */
const ACCOUNTS: Record<string, QuotaAccountRef> = {
  'claude-a': { scope: 'acct-1', provider: 'claude' },
  'claude-b': { scope: 'acct-1', provider: 'claude' },
  'claude-cc2': { scope: 'acct-2', provider: 'claude' },
  'codex-x': { scope: 'acct-3', provider: 'codex' },
};

function session(id: string, cliType: string, extra: Partial<SessionInfo> = {}): SessionInfo {
  return { id, name: id, cliType, processId: 1, ...extra };
}

class SessionStore extends EventEmitter {
  readonly sessions = new Map<string, SessionInfo>();
  add(s: SessionInfo): void { this.sessions.set(s.id, s); this.emit('session:added', s); }
  getSession(id: string): SessionInfo | null { return this.sessions.get(id) ?? null; }
  getAllSessions(): SessionInfo[] { return [...this.sessions.values()]; }
  updateSession(id: string, updates: Partial<SessionInfo>): void {
    Object.assign(this.sessions.get(id)!, updates);
    this.emit('session:updated', this.sessions.get(id));
  }
}

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-ledger-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); vi.useRealTimers(); });

function makeLedger(clock: { now: number }, file = path.join(dir, 'quota-snapshots.json')) {
  return new QuotaLedger({
    store: createQuotaSnapshotStore(file),
    cliTypes: () => Object.keys(ACCOUNTS),
    revision: () => 0,
    accountOf: (cliType) => ACCOUNTS[cliType] ?? null,
    now: () => clock.now,
  });
}

describe('QuotaLedger readings', () => {
  it('keeps the last known value after it goes stale, flagged not fresh but still valid', () => {
    const clock = { now: T0 };
    const ledger = makeLedger(clock);
    expect(ledger.record('acct-1', reading(T0))).toBe(true);

    clock.now = T0 + MIN;
    expect(ledger.get('acct-1')).toMatchObject({ fresh: true, valid: true, measuredAt: T0 });

    clock.now = T0 + SESSION_QUOTA_USAGE_MAX_AGE_MS + MIN;
    expect(ledger.get('acct-1')).toEqual({
      fiveHour: { usedPercent: 40, resetsAtEpochMs: T0 + 3 * HOUR },
      weekly: { usedPercent: 60, resetsAtEpochMs: T0 + 48 * HOUR },
      measuredAt: T0,
      fresh: false,
      valid: true,
    });
  });

  it('invalidates a window only once it has reset, leaving the other known', () => {
    const clock = { now: T0 };
    const ledger = makeLedger(clock);
    ledger.record('acct-1', reading(T0));

    clock.now = T0 + 3 * HOUR; // exactly at the reset: not yet past it
    expect(ledger.get('acct-1')?.fiveHour.usedPercent).toBe(40);

    clock.now = T0 + 3 * HOUR + 1;
    expect(ledger.get('acct-1')).toMatchObject({
      fiveHour: { usedPercent: null, resetsAtEpochMs: T0 + 3 * HOUR },
      weekly: { usedPercent: 60 },
      valid: false,
    });

    clock.now = T0 + 49 * HOUR;
    expect(ledger.get('acct-1')).toMatchObject({ fiveHour: { usedPercent: null }, weekly: { usedPercent: null }, valid: false });
  });

  it('returns null for an account it has never heard from', () => {
    expect(makeLedger({ now: T0 }).get('acct-1')).toBeNull();
  });

  it('never lets an older or unusable reading overwrite the held one', () => {
    const clock = { now: T0 + 10 * MIN };
    const ledger = makeLedger(clock);
    ledger.record('acct-1', reading(T0 + 5 * MIN, { five: 50 }));

    expect(ledger.record('acct-1', reading(T0, { five: 10 }))).toBe(false); // a stale transcript line
    expect(ledger.record('acct-1', reading(T0 + 6 * MIN, { fiveResetsAt: T0 }))).toBe(false); // window already reset
    expect(ledger.record('acct-1', reading(T0 + 6 * MIN, { five: 140 }))).toBe(false); // out of range
    expect(ledger.record('acct-1', reading(T0 + 20 * MIN))).toBe(false); // from the future
    expect(ledger.get('acct-1')?.fiveHour.usedPercent).toBe(50);

    expect(ledger.record('acct-1', reading(T0 + 7 * MIN, { five: 55 }))).toBe(true);
    expect(ledger.get('acct-1')?.fiveHour.usedPercent).toBe(55);
  });

  it('takes a weekly-only reading over a held 5h+weekly one, and keeps it across a restart', () => {
    const clock = { now: T0 };
    const ledger = makeLedger(clock);
    ledger.record('acct-3', reading(T0, { five: 0, week: 57 }));
    clock.now = T0 + MIN;
    const weeklyOnly: SessionQuotaUsageSnapshot = { weekly: { usedPercent: 3, resetsAtEpochMs: T0 + 100 * HOUR }, measuredAtEpochMs: T0 + MIN };
    expect(ledger.record('acct-3', weeklyOnly)).toBe(true);
    expect(ledger.get('acct-3')).toMatchObject({ weekly: { usedPercent: 3 }, fresh: true, valid: true });
    expect(ledger.get('acct-3')?.fiveHour).toBeUndefined();
    expect(makeLedger(clock).latest('acct-3')).toEqual(weeklyOnly);
  });

  it('survives a restart: a new ledger reloads the latest reading, now stale', () => {
    const clock = { now: T0 };
    makeLedger(clock).record('acct-1', reading(T0, { five: 33, week: 71 }));
    makeLedger(clock).record('acct-3', reading(T0, { five: 5, week: 9 }));

    clock.now = T0 + 2 * HOUR;
    const reloaded = makeLedger(clock);
    expect(reloaded.get('acct-1')).toMatchObject({ fiveHour: { usedPercent: 33 }, weekly: { usedPercent: 71 }, measuredAt: T0, fresh: false, valid: true });
    expect(reloaded.get('acct-3')?.weekly.usedPercent).toBe(9);
  });

  it('writes to disk only on a material change, not on every repeated reading', () => {
    const clock = { now: T0 };
    const file = path.join(dir, 'quota-snapshots.json');
    const ledger = makeLedger(clock, file);
    const sameWindows = { fiveResetsAt: T0 + 3 * HOUR, weekResetsAt: T0 + 48 * HOUR };
    ledger.record('acct-1', reading(T0, sameWindows));
    const body = fs.readFileSync(file, 'utf8');

    clock.now = T0 + MIN;
    ledger.record('acct-1', reading(clock.now, sameWindows));
    expect(fs.readFileSync(file, 'utf8')).toBe(body);

    clock.now = T0 + 6 * MIN;
    ledger.record('acct-1', reading(clock.now, sameWindows)); // same percent, but the on-disk "as of" is now 6 min old
    expect(fs.readFileSync(file, 'utf8')).not.toBe(body);

    clock.now = T0 + 7 * MIN;
    ledger.record('acct-1', reading(clock.now, { ...sameWindows, five: 42 })); // a real change is written at once
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))['acct-1'].fiveHour.usedPercent).toBe(42);
  });

  it('ignores a corrupt or hand-edited file instead of failing', () => {
    const file = path.join(dir, 'quota-snapshots.json');
    fs.writeFileSync(file, JSON.stringify({
      ok: { provider: 'claude', ...reading(T0) },
      badPercent: { ...reading(T0, { five: -4 }) },
      notAnObject: 7,
    }));
    const ledger = makeLedger({ now: T0 }, file);
    expect(ledger.get('ok')?.valid).toBe(true);
    expect(ledger.get('badPercent')).toBeNull();
    fs.writeFileSync(file, '{not json');
    expect(makeLedger({ now: T0 }, file).get('ok')).toBeNull();
  });
});

describe('QuotaLedger readings only move forward', () => {
  const windows = { fiveResetsAt: T0 + 3 * HOUR, weekResetsAt: T0 + 48 * HOUR };

  it('rejects a repeat of the held reading, but takes the same values measured later', () => {
    const clock = { now: T0 + 10 * MIN };
    const ledger = makeLedger(clock);
    expect(ledger.record('acct-1', reading(T0, windows))).toBe(true);
    expect(ledger.record('acct-1', reading(T0, windows))).toBe(false); // Codex re-reading the same log line
    expect(ledger.record('acct-1', reading(T0 + 5 * MIN, windows))).toBe(true); // a fresh confirmation moves "as of"
    expect(ledger.get('acct-1')?.measuredAt).toBe(T0 + 5 * MIN);
  });

  it('rejects a newer-stamped reading that would move an open window backwards (cached rate_limits)', () => {
    const clock = { now: T0 + 10 * MIN };
    const ledger = makeLedger(clock);
    ledger.record('acct-1', reading(T0, { ...windows, five: 50, week: 70 }));

    expect(ledger.record('acct-1', reading(T0 + 5 * MIN, { ...windows, five: 40, week: 70 }))).toBe(false);
    expect(ledger.record('acct-1', reading(T0 + 5 * MIN, { ...windows, five: 50, week: 65 }))).toBe(false);
    expect(ledger.get('acct-1')).toMatchObject({ fiveHour: { usedPercent: 50 }, weekly: { usedPercent: 70 }, measuredAt: T0 });
  });

  it('takes a lower percent once the window has a new reset time', () => {
    const clock = { now: T0 + 10 * MIN };
    const ledger = makeLedger(clock);
    ledger.record('acct-1', reading(T0, { ...windows, five: 90 }));
    expect(ledger.record('acct-1', reading(T0 + 5 * MIN, { ...windows, fiveResetsAt: T0 + 8 * HOUR, five: 2 }))).toBe(true);
    expect(ledger.get('acct-1')?.fiveHour).toEqual({ usedPercent: 2, resetsAtEpochMs: T0 + 8 * HOUR });
  });

  it('treats a held reading stamped in the future as replaceable after the clock steps back', () => {
    const clock = { now: T0 };
    const ledger = makeLedger(clock);
    ledger.record('acct-1', reading(T0, windows));
    clock.now = T0 - 2 * HOUR; // clock stepped back; the held reading now claims to be from the future
    expect(ledger.record('acct-1', reading(T0 - 2 * HOUR, { fiveResetsAt: T0 + 3 * HOUR, weekResetsAt: T0 + 48 * HOUR, five: 10 }))).toBe(true);
    expect(ledger.get('acct-1')).toMatchObject({ fiveHour: { usedPercent: 10 }, measuredAt: T0 - 2 * HOUR });
  });

  it('does not stay wedged on a future-stamped reading loaded from disk', () => {
    const file = path.join(dir, 'quota-snapshots.json');
    fs.writeFileSync(file, JSON.stringify({ 'acct-1': { provider: 'claude', ...reading(T0 + HOUR) } }));
    const ledger = makeLedger({ now: T0 }, file);
    expect(ledger.record('acct-1', reading(T0, { five: 12 }))).toBe(true);
    expect(ledger.get('acct-1')?.fiveHour.usedPercent).toBe(12);
  });
});

/** A store whose writes can be made to fail, recording what each write held. */
function flakyStore(): QuotaSnapshotStore & { failing: boolean; saves: Array<Map<string, StoredQuotaReading>> } {
  const store = {
    failing: false,
    saves: [] as Array<Map<string, StoredQuotaReading>>,
    load: () => new Map<string, StoredQuotaReading>(),
    save(entries: ReadonlyMap<string, StoredQuotaReading>): boolean {
      store.saves.push(new Map(entries));
      return !store.failing;
    },
  };
  return store;
}

describe('QuotaLedger saving', () => {
  const windows = { fiveResetsAt: T0 + 3 * HOUR, weekResetsAt: T0 + 48 * HOUR };
  const ledgerWith = (store: QuotaSnapshotStore, clock: { now: number }) => new QuotaLedger({
    store, cliTypes: () => Object.keys(ACCOUNTS), revision: () => 0, accountOf: cliType => ACCOUNTS[cliType] ?? null, now: () => clock.now,
  });

  it('retries after a failed write on the next reading, even one that has not moved', () => {
    const clock = { now: T0 + MIN };
    const store = flakyStore();
    const ledger = ledgerWith(store, clock);

    store.failing = true;
    ledger.record('acct-1', reading(T0, windows));
    expect(store.saves).toHaveLength(1);

    store.failing = false;
    clock.now = T0 + 2 * MIN;
    ledger.record('acct-1', reading(T0 + MIN, windows)); // same percent: would be skipped had the first write counted
    expect(store.saves).toHaveLength(2);

    clock.now = T0 + 3 * MIN;
    ledger.record('acct-1', reading(T0 + 2 * MIN, windows)); // now it really was saved, so this is skipped
    expect(store.saves).toHaveLength(2);
  });

  it('flush writes what the change rule skipped, once, and nothing when all is saved', () => {
    const clock = { now: T0 + 2 * MIN };
    const store = flakyStore();
    const ledger = ledgerWith(store, clock);
    ledger.record('acct-1', reading(T0, windows));
    ledger.record('acct-1', reading(T0 + MIN, windows)); // skipped as immaterial
    expect(store.saves).toHaveLength(1);

    ledger.flush();
    expect(store.saves).toHaveLength(2);
    expect(store.saves[1].get('acct-1')?.measuredAtEpochMs).toBe(T0 + MIN);
    ledger.flush();
    expect(store.saves).toHaveLength(2);
  });

  it('keeps a failed flush pending so the next flush tries again', () => {
    const clock = { now: T0 + 2 * MIN };
    const store = flakyStore();
    const ledger = ledgerWith(store, clock);
    ledger.record('acct-1', reading(T0, windows));
    ledger.record('acct-1', reading(T0 + MIN, windows));
    store.failing = true;
    ledger.flush();
    store.failing = false;
    ledger.flush();
    expect(store.saves).toHaveLength(3);
    ledger.flush();
    expect(store.saves).toHaveLength(3);
  });
});

describe('QuotaLedger account lookups are memoised', () => {
  it('resolves each CLI type once until the config revision changes', () => {
    let calls = 0;
    let revision = 0;
    const ledger = new QuotaLedger({
      cliTypes: () => ['claude-a', 'claude-b'],
      revision: () => revision,
      accountOf: (cliType) => { calls++; return ACCOUNTS[cliType] ?? null; },
      now: () => T0,
    });
    ledger.scopeForSession(session('1', 'claude-a'));
    ledger.scopeForSession(session('2', 'claude-a'));
    ledger.accounts();
    ledger.accounts();
    expect(calls).toBe(2); // claude-a and claude-b, once each

    revision++; // cli-types.yaml was edited or reloaded
    ledger.scopeForSession(session('3', 'claude-a'));
    expect(calls).toBe(3);
  });

  it('never caches a failed lookup', () => {
    let fail = true;
    const ledger = new QuotaLedger({
      cliTypes: () => ['claude-a'],
      revision: () => 0,
      accountOf: (cliType) => { if (fail) throw new Error('config broken'); return ACCOUNTS[cliType] ?? null; },
      now: () => T0,
    });
    expect(ledger.scopeForSession(session('1', 'claude-a'))).toBeNull();
    fail = false;
    expect(ledger.scopeForSession(session('1', 'claude-a'))).toBe('acct-1');
  });
});

describe('QuotaLedger accounts', () => {
  it('maps every CLI type of one account to the same scope, and excludes non-subscription rows', () => {
    const ledger = makeLedger({ now: T0 });
    const a = ledger.scopeForSession(session('1', 'claude-a'));
    expect(a).toBe('acct-1');
    expect(ledger.scopeForSession(session('2', 'claude-b'))).toBe(a);
    expect(ledger.scopeForSession(session('3', 'claude-cc2'))).toBe('acct-2');
    expect(ledger.scopeForSession(session('4', 'codex-x'))).toBe('acct-3');
    expect(ledger.scopeForSession(session('5', 'cmd'))).toBeNull();
    expect(ledger.scopeForSession(session('6', 'claude-a', { remote: { peerId: 'p', sessionId: 'x' } }))).toBeNull();
    expect(ledger.scopeForSession(session('7', 'claude-a', { apiTool: true }))).toBeNull();
    expect(ledger.scopeForSession(session('8', 'claude-a', { comfyUiTool: true }))).toBeNull();
  });

  it('lists each known account once with its CLI types and current reading', () => {
    const clock = { now: T0 };
    const ledger = makeLedger(clock);
    ledger.record('acct-1', reading(T0));
    ledger.record('gone', reading(T0)); // persisted account whose CLI types were since removed

    const accounts = ledger.accounts();
    expect(accounts.map(a => a.scope)).toEqual(['acct-1', 'acct-2', 'acct-3', 'gone']);
    expect(accounts[0]).toMatchObject({ provider: 'claude', cliTypes: ['claude-a', 'claude-b'], reading: { valid: true } });
    expect(accounts[1]).toMatchObject({ provider: 'claude', cliTypes: ['claude-cc2'], reading: null });
    expect(accounts[2]).toMatchObject({ provider: 'codex', cliTypes: ['codex-x'] });
    expect(accounts[3]).toMatchObject({ cliTypes: [], reading: { valid: true } });
  });
});

describe('quotaScope stability', () => {
  const home = path.join(os.tmpdir(), 'helm-quota-home');
  const claudeScope = (env: Record<string, string>) => quotaScope('u1', 'claude', env, home);

  it('gives one account one scope however its config home is spelled', () => {
    const unset = claudeScope({});
    expect(claudeScope({ CLAUDE_CONFIG_DIR: '' })).toBe(unset);
    expect(claudeScope({ CLAUDE_CONFIG_DIR: path.join(home, '.claude') })).toBe(unset);
    expect(claudeScope({ CLAUDE_CONFIG_DIR: path.join(home, '.claude') + path.sep })).toBe(unset);
    expect(claudeScope({ CLAUDE_CONFIG_DIR: path.join(home, '.claude_other') })).not.toBe(unset);
    expect(claudeScope({ CLAUDE_CONFIG_DIR: path.join(home, '.claude_other') + path.sep }))
      .toBe(claudeScope({ CLAUDE_CONFIG_DIR: path.join(home, '.claude_other') }));
  });

  it.runIf(process.platform === 'win32')('treats a config home that differs only in case as one account on Windows', () => {
    expect(claudeScope({ CLAUDE_CONFIG_DIR: 'C:\\Work\\Claude2' })).toBe(claudeScope({ CLAUDE_CONFIG_DIR: 'c:\\work\\claude2' }));
    expect(claudeScope({ CLAUDE_CONFIG_DIR: 'C:\\Work\\Claude2' })).not.toBe(claudeScope({ CLAUDE_CONFIG_DIR: 'C:\\Work\\Claude3' }));
    expect(claudeScope({ CLAUDE_CONFIG_DIR: 'C:\\Work\\Claude2' })).not.toBe(claudeScope({}));
  });

  it('still separates profiles and providers', () => {
    const codexHome = { CODEX_HOME: path.join(home, '.codex') };
    expect(quotaScope('u1', 'codex', {}, home)).toBe(quotaScope('u1', 'codex', codexHome, home));
    expect(quotaScope('u2', 'codex', {}, home)).not.toBe(quotaScope('u1', 'codex', {}, home));
    expect(quotaScope('u1', 'codex', {}, home)).not.toBe(claudeScope({}));
  });
});

describe('SessionQuotaUsageTracker over the ledger', () => {
  function rig(clock: { now: number }, sessions: SessionInfo[] = []) {
    const store = new SessionStore();
    sessions.forEach(s => store.sessions.set(s.id, s));
    const ledger = makeLedger(clock);
    const tracker = new SessionQuotaUsageTracker({ sessionManager: store, ledger, now: () => clock.now });
    tracker.start();
    return { store, ledger, tracker };
  }

  it('keeps the stale reading on its sessions instead of clearing it after the freshness window', () => {
    vi.useFakeTimers();
    const clock = { now: T0 };
    const { store, tracker } = rig(clock, [session('a', 'claude-a'), session('b', 'claude-b')]);
    tracker.report('a', reading(T0));

    vi.advanceTimersByTime(6 * HOUR);
    clock.now = T0 + 2 * HOUR;
    expect(store.getSession('a')?.quotaUsage?.fiveHour.usedPercent).toBe(40);
    expect(store.getSession('b')?.quotaUsage?.fiveHour.usedPercent).toBe(40);
    expect(describeQuotaUsage(store.getSession('b')!.quotaUsage!, clock.now).fresh).toBe(false);
    tracker.stop();
  });

  it('does not let an empty reading from one session wipe the account for the others', () => {
    const clock = { now: T0 };
    const { store, tracker } = rig(clock, [session('a', 'claude-a')]);
    tracker.report('a', reading(T0));

    store.add(session('fresh-session', 'claude-b')); // its statusline has no rate_limits yet
    expect(tracker.report('fresh-session', null)).toBe(true);
    expect(store.getSession('a')?.quotaUsage?.fiveHour.usedPercent).toBe(40);
    expect(store.getSession('fresh-session')?.quotaUsage?.fiveHour.usedPercent).toBe(40);
  });

  it('ignores a reading older than the one already held and one whose window has reset', () => {
    const clock = { now: T0 + 10 * MIN };
    const { store, tracker } = rig(clock, [session('a', 'claude-a'), session('codex', 'codex-x')]);
    tracker.report('a', reading(T0 + 5 * MIN, { five: 50 }));
    tracker.report('a', reading(T0, { five: 12 }));
    tracker.report('a', reading(T0 + 6 * MIN, { fiveResetsAt: T0 }));
    expect(store.getSession('a')?.quotaUsage?.fiveHour.usedPercent).toBe(50);
    expect(store.getSession('codex')?.quotaUsage).toBeUndefined();
  });

  it('does not re-record a stale reading that is reported again, so the history stays real', () => {
    const clock = { now: T0 + 3 * HOUR };
    const { store, tracker } = rig(clock, [session('a', 'codex-x')]);
    let updates = 0;
    store.on('session:updated', () => { updates++; });
    const lastLine = reading(T0, { fiveResetsAt: T0 + 4 * HOUR }); // Codex re-reads this same token_count line each refresh

    for (let i = 0; i < 3; i++) {
      clock.now += 11 * MIN;
      tracker.report('a', structuredClone(lastLine));
    }
    expect(updates).toBe(1);
    expect(store.getSession('a')?.quotaUsage?.history).toEqual([{ at: T0, fiveHour: 40, weekly: 60 }]);
  });

  it('stamps history with when the reading was measured, not when it arrived', () => {
    const clock = { now: T0 + 30 * MIN };
    const { store, tracker } = rig(clock, [session('a', 'claude-a')]);
    tracker.report('a', reading(T0 + 5 * MIN, { five: 10 }));
    tracker.report('a', reading(T0 + 25 * MIN, { five: 20 }));
    expect(store.getSession('a')?.quotaUsage?.history?.map(p => [p.at, p.fiveHour])).toEqual([[T0 + 5 * MIN, 10], [T0 + 25 * MIN, 20]]);
  });

  it('re-sends rows when an account window resets, so a phone holding the old row is corrected', () => {
    vi.useFakeTimers();
    const clock = { now: T0 };
    const { store, tracker } = rig(clock, [session('a', 'claude-a'), session('b', 'claude-b'), session('cc2', 'claude-cc2')]);
    tracker.report('a', reading(T0)); // 5h resets at T0+3h, weekly at T0+48h
    const updates: Record<string, number> = { a: 0, b: 0, cc2: 0 };
    store.on('session:updated', (s: SessionInfo) => { updates[s.id]++; });

    clock.now = T0 + 3 * HOUR + 1;
    vi.advanceTimersByTime(3 * HOUR + 1);
    expect(updates).toEqual({ a: 1, b: 1, cc2: 0 });
    expect(store.getSession('a')?.quotaUsage?.fiveHour.usedPercent).toBe(40); // raw reading untouched: unknown is derived

    clock.now = T0 + 48 * HOUR + 1;
    vi.advanceTimersByTime(45 * HOUR);
    expect(updates).toEqual({ a: 2, b: 2, cc2: 0 });
    tracker.stop();
  });

  it('restores the last known quota onto restored sessions after a restart', () => {
    const clock = { now: T0 };
    const first = rig(clock, [session('a', 'claude-a')]);
    first.tracker.report('a', reading(T0, { five: 61 }));
    first.tracker.stop();

    clock.now = T0 + 3 * HOUR;
    // Sessions come back from sessions.yaml without quotaUsage, before the tracker starts.
    const second = rig(clock, [session('a', 'claude-a'), session('b', 'claude-b'), session('cc2', 'claude-cc2')]);
    expect(second.store.getSession('a')?.quotaUsage?.fiveHour.usedPercent).toBe(61);
    expect(second.store.getSession('b')?.quotaUsage?.fiveHour.usedPercent).toBe(61);
    expect(second.store.getSession('cc2')?.quotaUsage).toBeUndefined();

    second.store.add(session('later', 'claude-a'));
    expect(second.store.getSession('later')?.quotaUsage?.fiveHour.usedPercent).toBe(61);
    second.tracker.stop();
  });

  it('shows a reading from before the restart as unknown for a window that reset meanwhile', () => {
    const clock = { now: T0 };
    const first = rig(clock, [session('a', 'claude-a')]);
    first.tracker.report('a', reading(T0));
    first.tracker.stop();

    clock.now = T0 + 4 * HOUR; // the 5h window ended while Helm was down
    const second = rig(clock, [session('a', 'claude-a')]);
    const usage = second.store.getSession('a')!.quotaUsage!;
    expect(describeQuotaUsage(usage, clock.now)).toMatchObject({ fiveHour: { usedPercent: null }, weekly: { usedPercent: 60 }, fresh: false, valid: false });
    second.tracker.stop();
  });
});
