/**
 * KeepWarmer: a session with keep-warm on gets a tiny prompt 10 s before its
 * CLI's cache timer lapses (4:50 for a 5-minute timer). It stops by itself after
 * the window it was switched on for, never touches a frozen or hookless session, and
 * leaves the clock to the hooks: an unanswered ping is retried a minute later.
 */
import { describe, expect, it, vi } from 'vitest';
import { KeepWarmer, keepWarmAfterMs } from '../src/session/keep-warmer.js';
import { buildKeepWarmPrompt } from '../src/session/keep-warm-prompt.js';
import { SessionManager } from '../src/session/manager.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** The ping a CLI type with no keepWarmPrompt gets. */
const KEEP_WARM_PROMPT = buildKeepWarmPrompt();
const NOW = 1_000_000_000;
/** The test CLI's cache timer is 5 min, so the ping is due at 4:50. */
const KEEP_WARM_AFTER_MS = 290_000;

function setup(patch: Record<string, unknown> = {}, atPrompt = new Set<string>()) {
  const sessions = new SessionManager();
  sessions.addSession({
    id: 's1', name: 'worker', cliType: 'test', processId: 1, workingDir: 'C:/w', hooked: true,
    keepWarm: true, lastPromptAt: NOW - KEEP_WARM_AFTER_MS, ...patch,
  });
  const sent: Array<[string, string]> = [];
  const clock = { now: NOW };
  const warmer = new KeepWarmer(sessions, async (id, text) => { sent.push([id, text]); }, () => ({ cacheExpireMinutes: 5 }), {
    now: () => clock.now, isPromptOpen: async id => atPrompt.has(id),
  });
  return { sessions, warmer, sent, clock };
}

describe('KeepWarmer', () => {
  it('skips a session at an open prompt, pings the others, and pings it once the prompt is gone', async () => {
    const atPrompt = new Set(['s1']);
    const { sessions, warmer, sent, clock } = setup({}, atPrompt);
    sessions.addSession({ ...sessions.getSession('s1')!, id: 's2', name: 'other' });
    await warmer.tick();
    expect(sent.map(([id]) => id)).toEqual(['s2']);
    atPrompt.clear();
    clock.now += 10_000;
    await warmer.tick();
    expect(sent.map(([id]) => id)).toEqual(['s2', 's1']);
  });

  it('never renews the cache of a temporary factory helper', async () => {
    const { warmer, sent } = setup({ helperForFactoryId: 'factory' });
    await warmer.tick();
    expect(sent).toEqual([]);
  });

  it("pings 10 s before each CLI type's cache timer lapses, never when Off", () => {
    expect(keepWarmAfterMs({ cacheExpireMinutes: 5 })).toBe(290_000);
    expect(keepWarmAfterMs(undefined)).toBe(3_590_000);
    expect(keepWarmAfterMs({ cacheExpireMinutes: 0 })).toBe(Infinity);
  });

  it('holds while green — a hook fired recently, so the CLI is still working — then pings once blue', async () => {
    const { sessions, warmer, sent } = setup({ activityLevel: 'active' });
    await warmer.tick();
    expect(sent).toEqual([]);
    sessions.updateSession('s1', { activityLevel: 'inactive' });
    await warmer.tick();
    expect(sent).toHaveLength(1);
  });

  it('pings the next session while the ping of the first is held back', async () => {
    const { sessions } = setup();
    sessions.addSession({ ...sessions.getSession('s1')!, id: 's2', name: 'other' });
    const sent: string[] = [];
    const warmer = new KeepWarmer(sessions, id => { sent.push(id); return new Promise(() => {}); }, () => ({ cacheExpireMinutes: 5 }), { now: () => NOW });
    await warmer.tick();
    expect(sent).toEqual(['s1', 's2']);
  });

  it('retries an unanswered ping a minute later, not sooner', async () => {
    const { warmer, sent, clock } = setup();
    await warmer.tick();
    clock.now = NOW + 59_999;
    await warmer.tick();
    expect(sent).toHaveLength(1);
    clock.now = NOW + 60_000;
    await warmer.tick();
    expect(sent).toHaveLength(2);
  });

  it('keeps exactly one marker pair, whatever the configured text carries', () => {
    // An older config stored the whole ping; a stray marker would close the pair early.
    expect(buildKeepWarmPrompt('{Esc}[HEARTBEAT_START] ping [heartbeat_end] more[HEARTBEAT_END]'))
      .toBe('[HEARTBEAT_START] ping  more[HEARTBEAT_END]');
    expect(buildKeepWarmPrompt('[HEARTBEAT_START][HEARTBEAT_END]')).toBe(KEEP_WARM_PROMPT);
  });

  it('does nothing inside the window, frozen, hookless, or without keep-warm', async () => {
    for (const patch of [
      { lastPromptAt: NOW - KEEP_WARM_AFTER_MS + 1 },
      { hooked: false },
      { frozen: true },
      { keepWarm: undefined },
    ]) {
      const { warmer, sent } = setup(patch);
      await warmer.tick();
      expect(sent).toEqual([]);
    }
  });
});
