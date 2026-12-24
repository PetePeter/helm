/**
 * Manager sleep (P-2599): a factory manager with keep-warm on goes to sleep after 3 keep-warm
 * pings with nothing real between them — Esc, Helm's quick compact with a handover, then no
 * pings — and wakes when its cache clock moves past what its own ping or compact left behind.
 */
import { describe, expect, it, vi } from 'vitest';
import { KeepWarmer, MANAGER_SLEEP_AFTER_PINGS } from '../src/session/keep-warmer.js';
import { SessionManager } from '../src/session/manager.js';
import { FACTORY_MANAGER_ROLE_ID } from '../src/session/role-manager.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const NOW = 1_000_000_000;
const DUE = 290_000; // 5-minute cache timer minus 10 s

function setup(patch: Record<string, unknown> = {}, compactFails = false) {
  const sessions = new SessionManager();
  sessions.addSession({
    id: 'm1', name: 'fm', cliType: 'test', processId: 1, workingDir: 'C:/w', hooked: true, keepWarm: true,
    lastPromptAt: NOW - DUE, factoryId: 'f1', factoryRoleId: FACTORY_MANAGER_ROLE_ID, ...patch,
  });
  const clock = { now: NOW };
  const pings: string[] = [];
  const escapes: string[] = [];
  const compacts: Array<[string, string]> = [];
  const inFlight = { value: false };
  const prompt = { open: false };
  const warmer = new KeepWarmer(sessions, async id => { pings.push(id); }, () => ({ cacheExpireMinutes: 5 }), {
    now: () => clock.now,
    isPromptOpen: async () => prompt.open,
    managerSleep: {
      escape: id => { escapes.push(id); },
      quickCompact: async (id, handover) => {
        if (compactFails) throw new Error('boom');
        compacts.push([id, handover]);
      },
      factoryName: () => 'Alpha',
      compactInFlight: () => inFlight.value,
    },
  });
  /** The hook answering our last action a second later, then the clock going stale again. */
  const answerAndIdle = async () => {
    sessions.updateSession('m1', { lastPromptAt: clock.now + 1_000 });
    clock.now += 2_000;
    await warmer.tick(); // settles the mark
    clock.now += DUE;
    await warmer.tick();
  };
  return { sessions, warmer, clock, pings, escapes, compacts, answerAndIdle, inFlight, prompt };
}

async function pingToSleep(t: ReturnType<typeof setup>) {
  await t.warmer.tick();
  for (let i = 1; i < MANAGER_SLEEP_AFTER_PINGS; i++) await t.answerAndIdle();
  expect(t.pings).toHaveLength(MANAGER_SLEEP_AFTER_PINGS);
  await t.answerAndIdle();
}

describe('KeepWarmer manager sleep', () => {
  it('after 3 idle pings: Esc, one quick compact with a handover, asleep, no more pings', async () => {
    const t = setup();
    await pingToSleep(t);
    expect(t.escapes).toEqual(['m1']);
    expect(t.compacts).toHaveLength(1);
    expect(t.compacts[0][1]).toContain('factory "Alpha"');
    expect(t.compacts[0][1]).toContain('factory_status');
    expect(t.warmer.isAsleep('m1')).toBe(true);
    expect(t.sessions.getSession('m1')?.frozen).toBeFalsy();
    // The compact's own reload touches the clock: that is not a wake.
    await t.answerAndIdle();
    t.clock.now += 10 * DUE;
    await t.warmer.tick();
    expect(t.warmer.isAsleep('m1')).toBe(true);
    expect(t.pings).toHaveLength(MANAGER_SLEEP_AFTER_PINGS);
    expect(t.compacts).toHaveLength(1);
  });

  it('real input wakes it, resets the count, and pings resume', async () => {
    const t = setup();
    await pingToSleep(t);
    await t.answerAndIdle(); // compact settles
    t.sessions.updateSession('m1', { lastPromptAt: t.clock.now }); // a message arrives
    t.clock.now += 1_000;
    await t.warmer.tick();
    expect(t.warmer.isAsleep('m1')).toBe(false);
    t.clock.now += DUE;
    await t.warmer.tick();
    expect(t.pings).toHaveLength(MANAGER_SLEEP_AFTER_PINGS + 1);
    // Count restarted: two more idle pings, then the next due moment sleeps again.
    for (let i = 1; i < MANAGER_SLEEP_AFTER_PINGS; i++) await t.answerAndIdle();
    expect(t.compacts).toHaveLength(1);
    await t.answerAndIdle();
    expect(t.compacts).toHaveLength(2);
  });

  it('busy after Esc: no compact, no sleep, retried later', async () => {
    const t = setup();
    await t.warmer.tick();
    for (let i = 1; i < MANAGER_SLEEP_AFTER_PINGS; i++) await t.answerAndIdle();
    t.sessions.updateSession('m1', { lastPromptAt: t.clock.now + 1_000 });
    t.clock.now += 2_000;
    await t.warmer.tick();
    t.clock.now += DUE;
    const orig = t.sessions.getSession.bind(t.sessions);
    vi.spyOn(t.sessions, 'getSession').mockImplementationOnce(id => ({ ...orig(id)!, activityLevel: 'active' }));
    await t.warmer.tick();
    expect(t.escapes).toEqual(['m1']);
    expect(t.compacts).toHaveLength(0);
    expect(t.warmer.isAsleep('m1')).toBe(false);
    t.clock.now += 60_000;
    await t.warmer.tick();
    expect(t.compacts).toHaveLength(1);
  });

  it('at an open prompt: no Esc and no compact, and a skipped ping is not counted as idle', async () => {
    const t = setup();
    t.prompt.open = true;
    for (let i = 0; i <= MANAGER_SLEEP_AFTER_PINGS; i++) { await t.warmer.tick(); t.clock.now += 60_000; }
    expect(t.pings).toEqual([]);
    t.prompt.open = false;
    await t.warmer.tick();
    for (let i = 1; i < MANAGER_SLEEP_AFTER_PINGS; i++) await t.answerAndIdle();
    expect(t.pings).toHaveLength(MANAGER_SLEEP_AFTER_PINGS);
    t.prompt.open = true;
    await t.answerAndIdle();
    expect([t.escapes, t.compacts]).toEqual([[], []]);
    expect(t.warmer.isAsleep('m1')).toBe(false);
    t.prompt.open = false;
    t.clock.now += 10_000;
    await t.warmer.tick();
    expect(t.escapes).toEqual(['m1']);
    expect(t.warmer.isAsleep('m1')).toBe(true);
  });

  it('a failed compact leaves it awake', async () => {
    const t = setup({}, true);
    await pingToSleep(t);
    expect(t.warmer.isAsleep('m1')).toBe(false);
  });

  it('workers and non-factory sessions never sleep', async () => {
    for (const patch of [{ factoryRoleId: 'coder' }, { factoryId: undefined, factoryRoleId: undefined }]) {
      const t = setup(patch);
      await t.warmer.tick();
      for (let i = 0; i < 5; i++) await t.answerAndIdle();
      expect(t.compacts).toHaveLength(0);
      expect(t.pings).toHaveLength(6);
    }
  });

  it('the compact moving the clock twice (clear, then reload) is not a wake; real input after it is', async () => {
    const t = setup();
    t.inFlight.value = true;
    await pingToSleep(t);
    // /clear stamps the clock, settles, then the reload prompt stamps it again.
    t.sessions.updateSession('m1', { lastPromptAt: t.clock.now + 1_000 });
    t.clock.now += 2_000;
    await t.warmer.tick();
    t.sessions.updateSession('m1', { lastPromptAt: t.clock.now + 1_000 });
    t.clock.now += 2_000;
    t.inFlight.value = false;
    await t.warmer.tick();
    t.clock.now += 10 * DUE;
    await t.warmer.tick();
    expect(t.warmer.isAsleep('m1')).toBe(true);
    expect(t.pings).toHaveLength(MANAGER_SLEEP_AFTER_PINGS);
    t.sessions.updateSession('m1', { lastPromptAt: t.clock.now });
    t.clock.now += 1_000;
    await t.warmer.tick();
    expect(t.warmer.isAsleep('m1')).toBe(false);
  });
});
