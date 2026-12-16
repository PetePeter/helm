/** The spawn cap reads the profile's quota ledger by ACCOUNT, and an unknown reading does not lift it. Real QuotaLedger, real git. */
import { describe, expect, it, vi } from 'vitest';
import { QuotaLedger } from '../../src/session/quota-ledger.js';
import type { SessionQuotaUsageSnapshot } from '../../src/session/quota-usage.js';
import { makeFactoryHarness } from './factory-harness.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.setConfig({ testTimeout: 60_000 });

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = 1_800_000_000_000;

/** claude-code and codex-a share account "acct-1"; codex is its own "acct-2"; copilot and plain have no subscription quota. */
const ACCOUNT_OF: Record<string, string> = { 'claude-code': 'acct-1', codex: 'acct-2' };

async function setup() {
  const h = makeFactoryHarness({ git: true });
  const clock = { now: T0 };
  const ledger = new QuotaLedger({
    cliTypes: () => Object.keys(ACCOUNT_OF),
    revision: () => 1,
    accountOf: cliType => ACCOUNT_OF[cliType] ? { scope: ACCOUNT_OF[cliType], provider: cliType === 'codex' ? 'codex' : 'claude' } : null,
    now: () => clock.now,
  });
  h.service.setQuotaLedger(() => ledger);
  const factory = h.factories.create({ projectId: h.project.id, name: 'Alpha', targetBranch: 'main', pushToRemote: false, maxWorkers: 8 });
  const fm = h.service.spawnCli('claude-code', h.workDir, 'FM', { roleId: 'factory-manager', factoryId: factory.id });
  const sm = await h.service.factorySpawn(fm.id, { roleId: 'sequence-manager', sequence: 'S', cliTypeId: 'claude-code' });
  const snapshot = (weekly: number, fiveHour: number, measuredAt = clock.now): SessionQuotaUsageSnapshot => ({
    fiveHour: { usedPercent: fiveHour, resetsAtEpochMs: clock.now + 3 * HOUR },
    weekly: { usedPercent: weekly, resetsAtEpochMs: clock.now + 48 * HOUR },
    measuredAtEpochMs: measuredAt,
  });
  let n = 0;
  const worker = (cliTypeId = 'claude-code') => h.service.factorySpawn(sm.sessionId, { roleId: 'worker', planId: h.planManager.create(h.workDir, `Task ${++n}`, 'x').humanId!, cliTypeId });
  const reviewer = (reviewOf?: string) => h.service.factorySpawn(sm.sessionId, { roleId: 'reviewer', cliTypeId: 'claude-code', ...(reviewOf ? { reviewOf } : {}) });
  return { h, clock, ledger, snapshot, worker, reviewer };
}

describe('a current reading pauses new work at weekly >= 85% or five-hour >= 90%', () => {
  it('lets work start below both caps and refuses at the weekly cap', async () => {
    const { ledger, snapshot, worker } = await setup();
    ledger.record('acct-1', snapshot(84, 10));
    await worker();
    ledger.record('acct-1', snapshot(85, 10));
    await expect(worker()).rejects.toThrow(/weekly quota .* 85% used/);
  });

  it('refuses at the five-hour cap even when the week is nearly empty', async () => {
    const { ledger, snapshot, worker } = await setup();
    ledger.record('acct-1', snapshot(10, 89));
    await worker();
    ledger.record('acct-1', snapshot(10, 90));
    await expect(worker()).rejects.toThrow(/five-hour quota .* 90% used/);
  });

  it('applies to every role, a reviewer included', async () => {
    const { ledger, snapshot, reviewer } = await setup();
    ledger.record('acct-1', snapshot(95, 10));
    await expect(reviewer()).rejects.toThrow(/quota/);
  });

  it('is per ACCOUNT: another account is unaffected, and a CLI type that shares the account is blocked with it', async () => {
    const { ledger, snapshot, worker } = await setup();
    ledger.record('acct-1', snapshot(95, 10));
    await expect(worker('claude-code')).rejects.toThrow(/quota/);
    await expect(worker('codex')).resolves.toBeDefined();
  });

  it('ignores a CLI type with no subscription quota', async () => {
    const { ledger, snapshot, worker } = await setup();
    ledger.record('acct-1', snapshot(99, 99));
    await expect(worker('copilot')).resolves.toBeDefined();
    await expect(worker('copilot')).resolves.toBeDefined();
  });
});

describe('an unknown reading does not lift the cap: one running worker per account', () => {
  const secondWorkerRefused = async (t: Awaited<ReturnType<typeof setup>>) => {
    await expect(t.worker()).resolves.toBeDefined();
    await expect(t.worker()).rejects.toThrow(/no current quota reading .* at most 1 worker/);
    // The other account has its own reading and is not held back.
    t.ledger.record('acct-2', t.snapshot(10, 10));
    await expect(t.worker('codex')).resolves.toBeDefined();
    await expect(t.worker('codex')).resolves.toBeDefined();
  };

  it('when none was ever reported', async () => {
    await secondWorkerRefused(await setup());
  });

  it('when the reading is stale (older than the freshness limit)', async () => {
    const t = await setup();
    t.ledger.record('acct-1', t.snapshot(10, 10));
    t.clock.now += 30 * MIN;
    expect(t.ledger.get('acct-1')?.fresh).toBe(false);
    await secondWorkerRefused(t);
  });

  it('when a window has reset since, so the percent is unknown', async () => {
    const t = await setup();
    t.ledger.record('acct-1', t.snapshot(10, 10));
    t.clock.now += 4 * HOUR; // past the five-hour reset
    expect(t.ledger.get('acct-1')?.valid).toBe(false);
    await secondWorkerRefused(t);
  });

  it('still starts managers and reviewers, which are not workers', async () => {
    const t = await setup();
    const worker = await t.worker();
    await expect(t.reviewer(worker.sessionId)).resolves.toBeDefined();
  });

  it('counts the account\'s workers across factories of the profile', async () => {
    const t = await setup();
    await t.worker();
    const other = t.h.factories.create({ projectId: t.h.project.id, name: 'Beta', targetBranch: 'main', pushToRemote: false });
    const fm2 = t.h.service.spawnCli('claude-code', t.h.workDir, 'FM2', { roleId: 'factory-manager', factoryId: other.id });
    const sm2 = await t.h.service.factorySpawn(fm2.id, { roleId: 'sequence-manager', sequence: 'Other', cliTypeId: 'claude-code' });
    const plan = t.h.planManager.create(t.h.workDir, 'Elsewhere', 'x');
    await expect(t.h.service.factorySpawn(sm2.sessionId, { roleId: 'worker', planId: plan.humanId!, cliTypeId: 'claude-code' })).rejects.toThrow(/at most 1 worker/);
  });
});

describe('factory:accounts reports the same verdict the spawn cap acts on', () => {
  it('per account: allowed under the caps, paused at one, limited with no or a stale reading', async () => {
    const { h, clock, ledger, snapshot } = await setup();
    const verdicts = () => Object.fromEntries(h.service.quotaAccounts().map(a => [a.cliTypes.join(','), a.cap]));
    expect(verdicts()).toEqual({ 'claude-code': { state: 'limited', reason: 'missing' }, codex: { state: 'limited', reason: 'missing' } });
    ledger.record('acct-1', snapshot(61, 42));
    ledger.record('acct-2', snapshot(10, 92));
    expect(verdicts()).toEqual({
      'claude-code': { state: 'allowed', weekly: 61, fiveHour: 42 },
      codex: { state: 'paused', window: 'fiveHour', usedPercent: 92, capPercent: 90, resetsAtEpochMs: T0 + 3 * HOUR },
    });
    clock.now += 2 * HOUR;
    expect(h.service.quotaAccounts().find(a => a.cliTypes.includes('claude-code'))).toMatchObject({
      cap: { state: 'limited', reason: 'stale' },
      reading: { fresh: false, weekly: { usedPercent: 61 } },
    });
  });
});

describe('factory:role-usage counts sessions per role', () => {
  it('counts the manager, sequence manager and each worker', async () => {
    const { h, worker } = await setup();
    await worker();
    await worker('codex');
    expect(h.service.roleUsage()).toMatchObject({ 'factory-manager': 1, 'sequence-manager': 1, worker: 2 });
  });
});

describe('the floor cap pill (FactoryNode.cap) reads the same verdict factory_spawn obeys', () => {
  const capOf = (t: Awaited<ReturnType<typeof setup>>) => t.h.service.factoryStatus().factories[0].cap;

  it('is stale while the members\' account has no current reading', async () => {
    const t = await setup();
    expect(capOf(t)).toMatchObject({ state: 'stale', provider: 'claude', reason: expect.stringMatching(/missing: 1 worker/) });
    t.ledger.record('acct-1', t.snapshot(10, 10));
    t.clock.now += 30 * MIN;
    expect(capOf(t)).toMatchObject({ state: 'stale', reason: expect.stringMatching(/stale/) });
  });

  it('is ok under both caps', async () => {
    const t = await setup();
    t.ledger.record('acct-1', t.snapshot(84, 89));
    expect(capOf(t)).toEqual({ state: 'ok' });
  });

  it('winds down at a cap, resuming when that window resets, while spawns are refused', async () => {
    const t = await setup();
    t.ledger.record('acct-1', t.snapshot(10, 92));
    expect(capOf(t)).toEqual({ state: 'winding', provider: 'claude', resumesAt: T0 + 3 * HOUR, reason: expect.stringMatching(/5h quota 92% used \(cap 90%\)/) });
    await expect(t.worker()).rejects.toThrow(/quota/);
  });

  it('takes the most restrictive account across members', async () => {
    const t = await setup();
    t.ledger.record('acct-1', t.snapshot(10, 10));
    t.ledger.record('acct-2', t.snapshot(10, 10));
    await t.worker('codex');
    expect(capOf(t).state).toBe('ok');
    t.clock.now += MIN;
    t.ledger.record('acct-2', t.snapshot(90, 10));
    expect(capOf(t)).toMatchObject({ state: 'winding', provider: 'codex', resumesAt: T0 + MIN + 48 * HOUR });
  });

  it('stays separate from the user\'s Pause', async () => {
    const t = await setup();
    t.ledger.record('acct-1', t.snapshot(10, 10));
    const id = t.h.service.factoryStatus().factories[0].id;
    t.h.factories.setPaused(id, true);
    expect(t.h.service.factoryStatus().factories[0]).toMatchObject({ paused: true, cap: { state: 'ok' } });
  });
});
