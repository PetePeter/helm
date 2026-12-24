/**
 * Worker-control MCP actions — session_clear / session_compact / session_export.
 * Verifies helmActions mapping resolution, $param substitution, and unconfigured errors.
 * The delivery boundary (deliverPromptSequenceToSession) is mocked to capture the
 * resolved sequence string that would be pasted into the target PTY.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { deliverSpy, quickCompactSpy } = vi.hoisted(() => ({
  deliverSpy: vi.fn(async () => undefined),
  quickCompactSpy: vi.fn(),
}));

vi.mock('../src/session/sequence-delivery.js', () => ({
  deliverPromptSequenceToSession: deliverSpy,
}));

vi.mock('../src/session/api/api-session-host.js', () => ({
  getApiSessionHost: () => ({ quickCompactSession: quickCompactSpy }),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { HelmSessionDeliveryService, QUICK_COMPACT_IN_FLIGHT_MAX_MS } from '../src/mcp/services/helm-session-delivery-service.js';
import type { CliTypeConfig } from '../src/config/loader.js';

/** Compacts the fake gate let through; await them before asserting delivery. */
let idleRuns: Promise<void>[] = [];
const afterIdle = () => Promise.all(idleRuns);

function makeService(entry: Partial<CliTypeConfig> | null, ptyRunning = true, opts: { holdIdle?: boolean } = {}) {
  idleRuns = [];
  const held: Array<() => Promise<void>> = [];
  const session: { id: string; name: string; cliType: string; cliSessionName: string; frozen?: boolean; compactRequestedAt?: number } = {
    id: 's1', name: 'worker', cliType: 'claude-code', cliSessionName: 'thread-1',
  };
  const sessionManager = {
    getSession: (id: string) => (id === 's1' ? session : null),
    getAllSessions: () => [session],
    setSessionFrozen: (_id: string, frozen: boolean) => { session.frozen = frozen; return session; },
    updateSession: (_id: string, patch: object) => Object.assign(session, patch),
  };
  const reloadEvents: string[] = [];
  const ptyManager = {
    has: () => ptyRunning,
    write: vi.fn(),
    deliverText: vi.fn(async (_sessionId: string, text: string) => { if (text) reloadEvents.push(text); }),
  };
  const configLoader = { getCliTypeEntry: () => entry, getCliTypeLabel: (ref: string) => ref };
  // Records arm order against deliverSpy so "armed before the command was
  // written" is assertable, not merely "both happened".
  const armed: Array<{ sessionId: string; text: string; deliveriesBefore: number }> = [];
  const arm = (sessionId: string, text: string) => {
    reloadEvents.push('arm');
    armed.push({ sessionId, text, deliveriesBefore: deliverSpy.mock.calls.length });
  };
  const handover = {
    arm,
    armFor: (sessionId: string, text: string, command: (onWaiting: () => void) => Promise<void>) => {
      arm(sessionId, text);
      return command(() => {});
    },
    isPending: () => false,
    whenSettled: async () => {},
    // Idle by default; holdIdle keeps the session busy until release().
    runWhenIdle: (_sessionId: string, run: () => Promise<void>) => {
      if (opts.holdIdle) held.splice(0, held.length, run);
      else idleRuns.push(run());
    },
  };
  const release = () => Promise.all(held.splice(0).map(run => run()));
  const service = new HelmSessionDeliveryService(
    sessionManager as any,
    ptyManager as any,
    configLoader as any,
    handover,
  );
  return { service, session, ptyManager, armed, reloadEvents, release };
}

/** Extract the `text` passed to the (mocked) delivery call at index. */
function deliveredText(callIndex = 0): string {
  return deliverSpy.mock.calls[callIndex][0].text;
}

describe('session_compact', () => {
  beforeEach(() => {
    deliverSpy.mockClear();
    process.env.HELM_CLEAR_SETTLE_DELAY_MS = '0';
  });

  // Regression: a codex factory manager's /compact kept a summary plus recent turns, so its context
  // stayed big; a factory role's compact is a quick compact (fresh context + transcript) instead.
  it('tries a quick compact for a factory role, and falls back to the CLI compact when no transcript is known', async () => {
    const { service, session } = makeService({ helmActions: { compact: '/compact $instruction{Enter}' } });
    Object.assign(session, { factoryRoleId: 'factory-manager', factoryId: 'f1' });
    // No transcript known in this harness, so the quick compact is impossible: it falls back to the CLI's compact.
    const result = await service.compactSession('s1', {});
    await afterIdle();
    expect(result.action).toBe('compact');
    expect(deliveredText()).toBe('/compact {Enter}');
  });

  // Regression: the shipped defaults said $instructions, and a raw substring
  // replace of $instruction left a stray "s" — "/compact s" wedged Codex.
  it('treats $instructions as the same placeholder, leaving no stray suffix', async () => {
    const { service } = makeService({ helmActions: { compact: '/compact $instructions{Enter}' } });
    await service.compactSession('s1', {});
    await afterIdle();
    expect(deliveredText()).toBe('/compact {Enter}');
    // A fresh session: a second compact straight after the first is answered as done.
    const { service: other } = makeService({ helmActions: { compact: '/compact $instructions{Enter}' } });
    await other.compactSession('s1', { instruction: 'focus' });
    await afterIdle();
    expect(deliveredText(1)).toBe('/compact focus{Enter}');
  });

  it('an API tool compacts through Helm\'s own /compact without any configured action', async () => {
    const { service, session } = makeService({ api: { baseUrl: 'http://x/v1', model: 'm', allowedTools: [] } });
    await service.compactSession('s1', { instruction: 'keep ids' });
    await afterIdle();
    expect(deliveredText()).toBe('/compact keep ids{Enter}');
    // No compact hook would ever spend the stamp.
    expect(session.compactRequestedAt).toBeUndefined();
  });

  it('preserves {Wait N} in the sequence (delivery awaits it to hold the MCP return)', async () => {
    const { service } = makeService({ helmActions: { compact: '/compact $instruction{Enter}{Wait 60000}' } });
    await service.compactSession('s1', { instruction: 'x' });
    await afterIdle();
    expect(deliveredText()).toContain('{Wait 60000}');
  });

  it('arms the handover before writing the command, and returns without waiting for it', async () => {
    const { service, armed } = makeService({ helmActions: { compact: '/compact $instruction{Enter}' } });

    const result = await service.compactSession('s1', { instruction: 'auth', handover: 'resume the migration' });
    await afterIdle();

    // Arming after the write would race the compaction's own output, losing the
    // fresh active→inactive edge the delivery waits on.
    expect(armed).toEqual([{ sessionId: 's1', text: 'resume the migration', deliveriesBefore: 0 }]);
    expect(deliveredText()).toBe('/compact auth{Enter}');
    // The caller is usually the session being compacted — blocking until the
    // handover lands would leave the tool call unanswered inside the discard.
    expect(result).toMatchObject({ ok: true, action: 'compact', sessionId: 's1', handoverPending: true });
  });

  it('writes nothing until the session is idle, then arms the handover and compacts', async () => {
    const { service, armed, release } = makeService({ helmActions: { compact: '/compact{Enter}' } }, true, { holdIdle: true });

    const result = await service.compactSession('s1', { handover: 'resume' });
    expect(deliverSpy).not.toHaveBeenCalled();
    expect(armed).toEqual([]);
    expect(result.note).toContain('Queued');

    await release();
    expect(armed).toEqual([{ sessionId: 's1', text: 'resume', deliveriesBefore: 0 }]);
    expect(deliveredText()).toBe('/compact{Enter}');
  });

  it('flags the compact as requested at call time, before the idle run, and withdraws it if the send fails', async () => {
    const { service, session, release } = makeService({ helmActions: { compact: '/compact{Enter}' } }, true, { holdIdle: true });

    await service.compactSession('s1', {});
    // Set before the session's own Stop, so that Stop is not held up by todo nudges.
    expect(session.compactRequestedAt).toEqual(expect.any(Number));

    deliverSpy.mockRejectedValueOnce(new Error('pty gone'));
    await release().catch(() => {});
    expect(session.compactRequestedAt).toBeUndefined();
  });
});

describe('session_clear', () => {
  beforeEach(() => {
    deliverSpy.mockClear();
    process.env.HELM_CLEAR_SETTLE_DELAY_MS = '0';
  });

  it('hands the note to the idle-wait, armed before the clear is written', async () => {
    const { service, armed } = makeService({ helmActions: { clear: '/clear{Enter}' } });
    const result = await service.clearSession('s1', { context: 'remember the migration' });
    expect(deliverSpy).toHaveBeenCalledTimes(1);
    expect(deliveredText(0)).toBe('/clear{Enter}');
    expect(armed).toEqual([{ sessionId: 's1', text: 'remember the migration', deliveriesBefore: 0 }]);
    expect(result.contextRelayed).toBe(true);
  });
});

describe('session_quick_compact', () => {
  let dir: string;
  beforeEach(() => {
    deliverSpy.mockClear();
    quickCompactSpy.mockReset();
    process.env.HELM_CLEAR_SETTLE_DELAY_MS = '0';
    dir = mkdtempSync(join(tmpdir(), 'helm-quick-compact-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('clears, reloads the configured initial prompt, then points at the stripped transcript', async () => {
    const { service, session, ptyManager, armed, reloadEvents } = makeService({
      helmActions: { clear: '/clear{Enter}' },
      initialPrompt: [{ label: 'Reload rules', sequence: 'Load the configured rules{Enter}' }],
      initialPromptDelay: 0,
    });
    const log = join(dir, 'log.jsonl');
    writeFileSync(log, [
      { type: 'user', message: { content: 'build the parser' } },
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Parser built.' }] } },
    ].map(r => JSON.stringify(r)).join('\n'));
    Object.assign(session, { cliTranscriptPath: log });
    const snapshots: Array<{ id: string; cleared: boolean }> = [];
    service.setCompactSnapshot(id => {
      snapshots.push({ id, cleared: deliverSpy.mock.calls.some(([call]) => call.text === '/clear{Enter}') });
    });

    const result = await service.quickCompactSession('s1', { handover: 'next: wire the CLI' });
    await afterIdle();
    await vi.waitFor(() => expect(armed).toHaveLength(1));

    // The recovery snapshot is only worth something if it is taken before the clear.
    expect(snapshots).toEqual([{ id: 's1', cleared: false }]);
    expect(deliveredText(1)).toBe('/clear{Enter}');
    expect(ptyManager.deliverText).toHaveBeenCalledWith('s1', 'Load the configured rules', expect.anything());
    // The shared reload scheduler arms the transcript pointer only after the configured sequence.
    expect(reloadEvents).toEqual(['Load the configured rules', 'arm']);
    expect(armed[0].deliveriesBefore).toBe(2);
    const prompt = armed[0].text;
    expect(prompt).toContain(result.transcriptFile);
    expect(prompt).toContain('next: wire the CLI');
    const stripped = readFileSync(result.transcriptFile, 'utf8');
    expect(stripped).toContain('build the parser');
    expect(stripped).toContain('Parser built.');
    expect(stripped).not.toContain('hmm');
    rmSync(result.transcriptFile, { force: true });
  });

  it('sends /clear only once the session is idle', async () => {
    const { service, session, release } = makeService({ helmActions: { clear: '/clear{Enter}' } }, true, { holdIdle: true });
    const log = join(dir, 'log.jsonl');
    writeFileSync(log, JSON.stringify({ type: 'user', message: { content: 'hi' } }));
    Object.assign(session, { cliTranscriptPath: log });

    const result = await service.quickCompactSession('s1', {});
    expect(deliverSpy).toHaveBeenCalledTimes(1);
    expect(deliveredText(0)).toBe('{Esc}{Wait 150}{Esc}{Wait 150}{Esc}{Wait 150}{Esc}');
    await release();
    expect(deliveredText(1)).toBe('/clear{Enter}');
    if ('transcriptFile' in result) rmSync(result.transcriptFile, { force: true });
  });

  /** A context reading taken after the last compaction, at the given fill. */
  const readingAfter = (at: number, tokens: number) =>
    ({ tokens, window: 200_000, measuredAtIso: new Date(at + 1_000).toISOString() });

  it('still compacts a recently compacted session whose context is back in amber/red', async () => {
    const { service, session } = makeService({ helmActions: { clear: '/clear{Enter}' } });
    const log = join(dir, 'log.jsonl');
    writeFileSync(log, JSON.stringify({ type: 'user', message: { content: 'x' } }));
    const at = Date.now() - 60_000;
    Object.assign(session, { cliTranscriptPath: log, lastCliCompactAt: at, contextUsage: readingAfter(at, 190_000) });

    const result = await service.quickCompactSession('s1', {});
    await afterIdle();
    expect(deliveredText(1)).toBe('/clear{Enter}');
    rmSync((result as { transcriptFile: string }).transcriptFile, { force: true });
  });

  it("a second quick compact right after Helm's own one is a no-op (the Codex double compaction)", async () => {
    const { service, session } = makeService({ helmActions: { clear: '/clear{Enter}' } });
    const log = join(dir, 'log.jsonl');
    writeFileSync(log, JSON.stringify({ type: 'user', message: { content: 'x' } }));
    Object.assign(session, { cliTranscriptPath: log });

    const first = await service.quickCompactSession('s1', {});
    await afterIdle();
    const deliveriesAfterFirst = deliverSpy.mock.calls.length;
    expect(deliveriesAfterFirst).toBeGreaterThan(0);
    await service.quickCompactSession('s1', {});
    await afterIdle();
    expect(deliverSpy).toHaveBeenCalledTimes(deliveriesAfterFirst);
    rmSync((first as { transcriptFile: string }).transcriptFile, { force: true });
  });

  it('a quick compact whose reload never lands stops counting as in flight after its limit', async () => {
    vi.useFakeTimers();
    try {
      const { service, session } = makeService({ helmActions: { clear: '/clear{Enter}' } }, true, { holdIdle: true });
      const log = join(dir, 'log.jsonl');
      writeFileSync(log, JSON.stringify({ type: 'user', message: { content: 'x' } }));
      Object.assign(session, { cliTranscriptPath: log });
      const result = await service.quickCompactSession('s1', {});
      expect(service.isQuickCompactInFlight('s1')).toBe(true);
      vi.advanceTimersByTime(QUICK_COMPACT_IN_FLIGHT_MAX_MS - 1);
      expect(service.isQuickCompactInFlight('s1')).toBe(true);
      vi.advanceTimersByTime(1);
      expect(service.isQuickCompactInFlight('s1')).toBe(false);
      rmSync((result as { transcriptFile: string }).transcriptFile, { force: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a second compaction asked while the first still waits for idle is answered as done', async () => {
    const { service, session, release } = makeService({ helmActions: { clear: '/clear{Enter}', compact: '/compact{Enter}' } }, true, { holdIdle: true });
    const log = join(dir, 'log.jsonl');
    writeFileSync(log, JSON.stringify({ type: 'user', message: { content: 'x' } }));
    Object.assign(session, { cliTranscriptPath: log });

    const first = await service.quickCompactSession('s1', {});
    const second = await service.quickCompactSession('s1', {});
    const third = await service.compactSession('s1');
    expect(second).not.toHaveProperty('transcriptFile');
    expect(third).toMatchObject({ ok: true, action: 'compact', handoverPending: false });
    await release();
    expect(deliverSpy).toHaveBeenCalledTimes(2);
    expect(deliveredText(1)).toBe('/clear{Enter}');
    rmSync((first as { transcriptFile: string }).transcriptFile, { force: true });
  });

  it('thaws a frozen session first — Quick compact must type /clear into it', async () => {
    const { service, session, armed } = makeService({ helmActions: { clear: '/clear{Enter}' } });
    const log = join(dir, 'log.jsonl');
    writeFileSync(log, JSON.stringify({ type: 'user', message: { content: 'x' } }));
    Object.assign(session, { cliTranscriptPath: log, frozen: true });

    const result = await service.quickCompactSession('s1', {});
    await afterIdle();

    expect(session.frozen).toBe(false);
    expect(deliveredText(1)).toBe('/clear{Enter}');
    expect(armed).toHaveLength(1);
    rmSync(result.transcriptFile, { force: true });
  });

  it('routes API sessions to their history owner without delivering /clear', async () => {
    quickCompactSpy.mockResolvedValue({ queued: false, archiveFile: 'archive.json', transcriptFile: 'history.md' });
    const { service, session } = makeService({ api: { baseUrl: 'http://x/v1', model: 'm', allowedTools: ['Read'] } });
    session.frozen = true;

    const result = await service.quickCompactSession('s1', { handover: 'keep the ids' });
    await afterIdle();

    expect(quickCompactSpy).toHaveBeenCalledWith('s1', 'keep the ids');
    expect(deliverSpy).not.toHaveBeenCalled();
    expect(session.frozen).toBe(false);
    expect(result).toMatchObject({ transcriptFile: 'history.md', archiveFile: 'archive.json' });
  });

  it('refuses without a hook-reported transcript and never clears', async () => {
    const { service } = makeService({ helmActions: { clear: '/clear{Enter}' } });
    await expect(service.quickCompactSession('s1', {})).rejects.toThrow(/No transcript known/);
    expect(deliverSpy).not.toHaveBeenCalled();
  });
});

describe('worker actions — PTY guard', () => {
  beforeEach(() => {
    deliverSpy.mockClear();
    process.env.HELM_CLEAR_SETTLE_DELAY_MS = '0';
  });

  it('throws when the target PTY is not running', async () => {
    const { service } = makeService({ helmActions: { compact: '/compact{Enter}' } }, false);
    await expect(service.compactSession('s1', {})).rejects.toThrow(/not running/);
  });
});
