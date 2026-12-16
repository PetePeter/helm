import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigLoader } from '../../src/config/loader.js';
import type { SessionInfo } from '../../src/types/session.js';
import { QuotaLedger } from '../../src/session/quota-ledger.js';
import { createQuotaAccountResolver, reportCodexTranscriptQuota } from '../../src/session/quota-wiring.js';
import { SessionQuotaUsageTracker } from '../../src/session/session-quota-usage-tracker.js';

const FIVE_HOURS_S = 5 * 60 * 60;
const WEEK_S = 7 * 24 * 60 * 60;

/** Real ConfigLoader over a temp config dir: the resolver must read what the app really reads. */
let dir: string;
let loader: ConfigLoader;
const ids: Record<string, string> = {};
const priorHome = process.env.HELM_QUOTA_TEST_HOME;

let seq = 0;
function cliType(displayName: string, extra: Record<string, unknown>): [string, unknown] {
  return [`00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, { name: displayName, displayName, spawnCommand: 'x', ...extra }];
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-wiring-'));
  process.env.HELM_QUOTA_TEST_HOME = path.join(dir, 'homes');
  const entries = [
    cliType('claude default', { provider: 'claude' }),
    cliType('claude explicit default', { provider: 'claude', env: [{ name: 'CLAUDE_CONFIG_DIR', value: path.join(os.homedir(), '.claude') }] }),
    cliType('claude second account', { provider: 'claude', env: [{ name: 'CLAUDE_CONFIG_DIR', value: '${HELM_QUOTA_TEST_HOME}' + path.sep + 'two' }] }),
    cliType('claude second again', { provider: 'claude', env: [{ name: 'CLAUDE_CONFIG_DIR', value: path.join(dir, 'homes', 'two') + path.sep }] }),
    cliType('claude api key', { provider: 'claude', env: [{ name: 'ANTHROPIC_API_KEY', value: 'sk-test' }] }),
    cliType('codex default', { provider: 'codex' }),
    cliType('copilot', { provider: 'copilot' }),
    cliType('unmapped', { provider: null }),
  ];
  fs.writeFileSync(path.join(dir, 'settings.yaml'), '{}\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'cli-types.yaml'), YAML.stringify(Object.fromEntries(entries)), 'utf8');
  loader = new ConfigLoader(dir);
  loader.load();
  for (const key of loader.getCliTypes()) ids[loader.getCliTypeEntry(key)!.displayName!] = key;
});

afterEach(() => {
  if (priorHome === undefined) delete process.env.HELM_QUOTA_TEST_HOME; else process.env.HELM_QUOTA_TEST_HOME = priorHome;
  for (const key of Object.keys(ids)) delete ids[key];
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('createQuotaAccountResolver on a real ConfigLoader', () => {
  it('maps CLI types to accounts through each type\'s own env, expanding variables as the spawn does', () => {
    const accountOf = createQuotaAccountResolver('1', loader);
    const scope = (name: string) => accountOf(ids[name])?.scope;

    expect(accountOf(ids['claude default'])).toMatchObject({ provider: 'claude' });
    expect(scope('claude explicit default')).toBe(scope('claude default'));
    expect(scope('claude second account')).toBeDefined();
    expect(scope('claude second account')).not.toBe(scope('claude default'));
    expect(scope('claude second again')).toBe(scope('claude second account')); // ${VAR} expanded, trailing separator ignored
    expect(accountOf(ids['codex default'])).toMatchObject({ provider: 'codex' });
    expect(scope('codex default')).not.toBe(scope('claude default'));
  });

  it('gives no account to API-key, other-provider, unmapped and unknown CLI types', () => {
    const accountOf = createQuotaAccountResolver('1', loader);
    expect(accountOf(ids['claude api key'])).toBeNull();
    expect(accountOf(ids.copilot)).toBeNull();
    expect(accountOf(ids.unmapped)).toBeNull();
    expect(accountOf('no-such-type')).toBeNull();
  });

  it('keeps profiles apart', () => {
    expect(createQuotaAccountResolver('1', loader)(ids['claude default'])?.scope)
      .not.toBe(createQuotaAccountResolver('2', loader)(ids['claude default'])?.scope);
  });
});

describe('reportCodexTranscriptQuota', () => {
  class SessionStore extends EventEmitter {
    readonly sessions = new Map<string, SessionInfo>();
    getSession(id: string) { return this.sessions.get(id) ?? null; }
    getAllSessions() { return [...this.sessions.values()]; }
    updateSession(id: string, updates: Partial<SessionInfo>) {
      Object.assign(this.sessions.get(id)!, updates);
      this.emit('session:updated', this.sessions.get(id));
    }
  }

  function tokenCountLine(now: number, fiveHour: number, weekly: number): string {
    const nowS = Math.floor(now / 1000);
    return JSON.stringify({
      timestamp: new Date(now).toISOString(),
      type: 'event_msg',
      payload: { type: 'token_count', rate_limits: {
        primary: { used_percent: fiveHour, window_minutes: 300, resets_at: nowS + FIVE_HOURS_S },
        secondary: { used_percent: weekly, window_minutes: 10080, resets_at: nowS + WEEK_S },
      } },
    });
  }

  function rig(transcriptLines: string[], cliName = 'codex default', extra: Partial<SessionInfo> = {}) {
    const transcript = path.join(dir, 'rollout.jsonl');
    fs.writeFileSync(transcript, transcriptLines.join('\n'));
    const store = new SessionStore();
    store.sessions.set('s1', { id: 's1', name: 's1', cliType: ids[cliName], processId: 1, cliTranscriptPath: transcript, ...extra });
    const ledger = new QuotaLedger({
      cliTypes: () => loader.getCliTypes(),
      revision: () => loader.getCliTypesRevision(),
      accountOf: createQuotaAccountResolver('1', loader),
    });
    const tracker = new SessionQuotaUsageTracker({ sessionManager: store, ledger });
    tracker.start();
    const refresh = () => reportCodexTranscriptQuota(store.getSession('s1')!, loader.getCliTypeEntry(store.getSession('s1')!.cliType), tracker);
    return { store, ledger, tracker, refresh };
  }

  it('turns the latest token_count in the transcript into the account quota, once per distinct reading', () => {
    const now = Date.now() - 60_000;
    const { store, refresh } = rig([tokenCountLine(now - 120_000, 5, 50), tokenCountLine(now, 13, 65)]);
    let updates = 0;
    store.on('session:updated', () => { updates++; });

    refresh();
    expect(store.getSession('s1')?.quotaUsage).toMatchObject({ fiveHour: { usedPercent: 13 }, weekly: { usedPercent: 65 }, measuredAtEpochMs: now });
    refresh(); // every transcript refresh re-reads the same last line
    refresh();
    expect(updates).toBe(1);
    expect(store.getSession('s1')?.quotaUsage?.history).toHaveLength(1);
  });

  it('is a no-op for non-Codex CLI types, remote rows, and transcripts without limits', () => {
    const line = tokenCountLine(Date.now() - 60_000, 13, 65);
    const claude = rig([line], 'claude default');
    claude.refresh();
    expect(claude.store.getSession('s1')?.quotaUsage).toBeUndefined();

    const remote = rig([line], 'codex default', { remote: { peerId: 'p', sessionId: 'x' } });
    remote.refresh();
    expect(remote.store.getSession('s1')?.quotaUsage).toBeUndefined();

    const quiet = rig([JSON.stringify({ type: 'session_meta' })]);
    quiet.refresh();
    expect(quiet.store.getSession('s1')?.quotaUsage).toBeUndefined();
  });

  it('a Codex log that stops reporting limits does not clear the account quota', () => {
    const now = Date.now() - 60_000;
    const { store, refresh } = rig([tokenCountLine(now, 13, 65)]);
    refresh();
    fs.writeFileSync(store.getSession('s1')!.cliTranscriptPath!, JSON.stringify({ type: 'event_msg', payload: { type: 'token_count' } }));
    refresh();
    expect(store.getSession('s1')?.quotaUsage?.fiveHour.usedPercent).toBe(13);
  });
});
