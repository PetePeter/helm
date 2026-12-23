// @vitest-environment jsdom

/**
 * Regression tests for rows of closed sessions that stayed in the desktop list.
 *
 * Main decides which sessions exist. The window hears about changes through
 * pushes that can arrive late, and through list calls whose answers can arrive
 * out of order. These run the real TerminalManager and the real bootstrap
 * against a fake main process that controls when each answer arrives.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class MockResizeObserver { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver = MockResizeObserver;

/** Everything any terminal view was given to show. */
const shown = vi.hoisted(() => [] as string[]);

vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn(function (this: any) {
    const sub = () => ({ dispose: () => {} });
    Object.assign(this, {
      loadAddon: () => {}, open: () => {}, write: (data: string) => { shown.push(data); }, focus: () => {}, blur: () => {}, clear: () => {},
      dispose: () => {}, scrollToBottom: () => {}, scrollLines: () => {}, refresh: () => {},
      hasSelection: () => false, getSelection: () => '', clearSelection: () => {},
      attachCustomKeyEventHandler: () => {}, attachCustomWheelEventHandler: () => {},
      onData: sub, onResize: sub, onTitleChange: sub,
      buffer: { active: { type: 'normal', baseY: 0, cursorY: 0, length: 0, getLine: () => undefined } },
      cols: 120, rows: 30, options: {}, parser: { registerCsiHandler: sub },
    });
    return this;
  }),
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: vi.fn(function (this: any) { this.fit = () => {}; return this; }) }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: vi.fn(function (this: any) { return this; }) }));
vi.mock('@xterm/addon-search', () => ({ SearchAddon: vi.fn(function (this: any) { return this; }) }));
vi.mock('../renderer/bindings.js', () => ({ initConfigCache: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../renderer/gamepad.js', () => ({
  browserGamepad: {
    start: vi.fn(), stop: vi.fn(), onButton: vi.fn(() => () => {}), onRelease: vi.fn(() => () => {}),
    getCount: vi.fn(() => 0), setRepeatConfig: vi.fn(),
  },
}));
vi.mock('../renderer/paste-handler.js', () => ({ setupKeyboardRelay: vi.fn() }));
vi.mock('../renderer/stores/navigation.js', () => ({
  useNavigationStore: () => ({
    activateSession: vi.fn(), syncSidebarToSession: vi.fn(), onNavListRebuilt: vi.fn(),
    navigateToSession: vi.fn().mockResolvedValue(undefined),
  }),
}));

import { state } from '../renderer/state.js';
import { getTerminalManager } from '../renderer/runtime/terminal-provider.js';
import { adoptReturnedSession, bootstrap, doSpawn, refreshSessions, teardown } from '../renderer/composables/useAppBootstrap.js';
import { loadSessionsData, setTerminalManagerGetter } from '../renderer/screens/sessions.js';
import { doSpawn as doSpawnFromScreen } from '../renderer/screens/sessions-spawn.js';

interface Row { id: string; name: string; cliType: string; processId: number; workingDir: string }
const row = (id: string): Row => ({ id, name: `Name ${id}`, cliType: 'mock', processId: 1, workingDir: '/repo' });

/** Main's list, plus control over when a call's answer reaches the window. */
class FakeMain {
  sessions = new Map<string, Row>();
  private spawnedCb: (session: Row) => unknown = () => {};
  private removedCb: (id: string) => unknown = () => {};
  private dataCbs: Array<(id: string, data: string) => void> = [];
  private holding = false;
  private held: Array<{ release: () => void; fail: () => void }> = [];
  spawnCommand: () => Promise<unknown> = async () => ({ command: 'mock', args: [] });
  attach: () => Promise<unknown> = async () => ({ success: true, replay: '' });
  ptySpawn: (id: string) => Promise<unknown> = async id => { this.sessions.set(id, row(id)); return { success: true }; };

  /** The answer is main's list at call time; it may be delivered later. */
  load = (): Promise<Row[]> => {
    const answer = [...this.sessions.values()];
    if (!this.holding) return Promise.resolve(answer);
    return new Promise((resolve, reject) => {
      this.held.push({ release: () => resolve(answer), fail: () => reject(new Error('load failed')) });
    });
  };
  holdLoads(): void { this.holding = true; }
  resumeLoads(): void { this.holding = false; }
  async heldLoad(index: number) {
    await vi.waitFor(() => expect(this.held.length).toBeGreaterThan(index));
    return this.held[index];
  }

  add(id: string): void { this.sessions.set(id, row(id)); }
  pushSpawned(id: string): void { void this.spawnedCb(row(id)); }
  remove(id: string): void { this.sessions.delete(id); }
  pushData(id: string, data: string): void { this.dataCbs.forEach(cb => cb(id, data)); }
  pushRemoved(id: string): void { void this.removedCb(id); }

  api(): Record<string, unknown> {
    const known: Record<string, unknown> = {
      configGetSpawnCommand: () => this.spawnCommand(),
      terminalAttach: () => this.attach(),
      ptySpawn: (id: string) => this.ptySpawn(id),
      onSessionSpawned: (cb: (session: Row) => unknown) => { this.spawnedCb = cb; return () => {}; },
      onSessionRemoved: (cb: (id: string) => unknown) => { this.removedCb = cb; return () => {}; },
      configGetAll: async () => ({}),
      configGetCliTypes: async () => ['mock'],
      configGetWorkingDirs: async () => [],
      configGetSessionGroupPrefs: async () => ({ order: [], collapsed: [], bookmarked: [] }),
      configGetEscProtectionEnabled: async () => true,
      planStartableForDir: async () => [],
      planDoingForSession: async () => [],
      profileGetActive: async () => 'default',
      ptyKill: async () => ({ success: true }),
      ptyResize: async () => undefined,
      ptyMarkSwitching: async () => undefined,
    };
    known.onPtyData = (cb: (id: string, data: string) => void) => { this.dataCbs.push(cb); return () => {}; };
    for (const name of ['onPtyExit', 'onPtyActivityChange', 'onNotificationClick', 'onPlanChanged',
      'onPatternScheduleCreated', 'onPatternScheduleFired', 'onPatternScheduleCancelled', 'onSessionUpdated']) {
      known[name] = () => () => {};
    }
    return known;
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

const listed = () => state.sessions.map(session => session.id).sort();
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

let main: FakeMain;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  main = new FakeMain();
  (window as any).gamepadCli = main.api();
  (window as any).sessionStore = { load: main.load };
  state.sessions = [];
  state.activeSessionId = null;
  state.gridSessions.clear();
  state.gridNumbers.clear();
  const container = document.createElement('div');
  document.body.appendChild(container);
  await bootstrap({ terminalContainer: container, handleButton: vi.fn(), handleRelease: vi.fn() });
  setTerminalManagerGetter(getTerminalManager as never);
  main.add('stays');
  await refreshSessions();
});

afterEach(async () => {
  main.resumeLoads();
  await settle();
  teardown();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('a session closed in main leaves the desktop list for good', () => {
  it('when the removal arrives while the window is still adopting the session', async () => {
    const command = deferred<unknown>();
    main.spawnCommand = () => command.promise;
    // Both pushes were queued: main has long closed the session when the first is handled.
    main.pushSpawned('ghost');
    main.pushRemoved('ghost');
    await settle();
    command.resolve({ command: 'mock', args: [] });
    await settle();
    await refreshSessions();

    expect(listed()).toEqual(['stays']);
    expect(getTerminalManager()!.hasTerminal('ghost')).toBe(false);
  });

  it('when a list asked for before the removal is answered after it, and the row is selected', async () => {
    main.add('ghost');
    await refreshSessions();
    main.holdLoads();
    const older = refreshSessions();
    const oldAnswer = await main.heldLoad(0);

    main.remove('ghost');
    main.pushRemoved('ghost');
    const newAnswer = await main.heldLoad(1);
    main.resumeLoads();
    oldAnswer.release();
    await older;
    getTerminalManager()!.ensureTerminal('ghost'); // what selecting the row does
    newAnswer.release();
    await settle();

    expect(listed()).toEqual(['stays']);
    expect(getTerminalManager()!.hasTerminal('ghost')).toBe(false);
  });

  it('when two refreshes finish in reverse order', async () => {
    main.add('ghost');
    main.holdLoads();
    const older = refreshSessions();
    const oldAnswer = await main.heldLoad(0);
    main.remove('ghost'); // no push yet: only the newer answer knows
    const newer = refreshSessions();
    const newAnswer = await main.heldLoad(1);
    newAnswer.release();
    await newer;
    oldAnswer.release();
    await older;

    expect(listed()).toEqual(['stays']);
  });

  it('when its terminal is open here but no removal push ever came', async () => {
    main.add('ghost');
    await refreshSessions();
    getTerminalManager()!.ensureTerminal('ghost');
    main.remove('ghost');
    await refreshSessions();

    expect(listed()).toEqual(['stays']);
    expect(getTerminalManager()!.hasTerminal('ghost')).toBe(false);
  });

  it.each([['before', true], ['after', false]])(
    'when it closes while returning from a grid window, the refresh ending %s the adoption', async (_when, refreshFirst) => {
      main.add('ghost');
      const replay = deferred<unknown>();
      const attaching = deferred();
      main.attach = () => { attaching.resolve(); return replay.promise; };
      const returning = adoptReturnedSession('ghost');
      await attaching.promise;
      main.remove('ghost');
      main.holdLoads();
      main.pushRemoved('ghost');
      const answer = await main.heldLoad(0);
      main.resumeLoads();
      if (refreshFirst) { answer.release(); await settle(); }
      replay.resolve({ success: true, replay: '' });
      await returning;
      answer.release();
      await settle();

      expect(listed()).toEqual(['stays']);
      expect(getTerminalManager()!.hasTerminal('ghost')).toBe(false);
    },
  );
});

describe('the list catches up without anyone asking again', () => {
  it('when returning grid sessions outdate every list answer after a late spawn push', async () => {
    const ids = ['grid-1', 'grid-2', 'grid-3'];
    ids.forEach(id => main.add(id));
    await refreshSessions();
    const replays: Array<ReturnType<typeof deferred<unknown>>> = [];
    main.attach = () => { const replay = deferred<unknown>(); replays.push(replay); return replay.promise; };
    const returning = ids.map(id => adoptReturnedSession(id));
    await vi.waitFor(() => expect(replays).toHaveLength(3));

    main.holdLoads();
    main.pushSpawned('ghost'); // main closed it long ago
    for (let i = 0; i < 3; i++) {
      const answer = await main.heldLoad(i);
      replays[i].resolve({ success: true, replay: '' });
      await returning[i];
      if (i === 2) main.resumeLoads();
      answer.release();
    }

    await vi.waitFor(() => {
      expect(getTerminalManager()!.hasTerminal('ghost')).toBe(false);
      expect(listed()).toEqual([...ids, 'stays']);
    });
    ids.forEach(id => expect(getTerminalManager()!.hasTerminal(id)).toBe(true));
  });

  it('when the read after a failed spawn fails once', async () => {
    main.ptySpawn = async () => { throw new Error('ipc failed'); };
    main.holdLoads();
    expect(await doSpawn('mock', '/repo', undefined, undefined, 'mine')).toBe(false);
    const answer = await main.heldLoad(0);
    main.resumeLoads();
    main.add('later'); // no push: only another read can show it
    answer.fail();

    await vi.waitFor(() => expect(listed()).toEqual(['later', 'stays']));
  });
});

describe('a spawn that fails after a refresh showed its row', () => {
  const failures: Array<[string, () => unknown]> = [
    ['answers false', () => ({ success: false, error: 'no' })],
    ['rejects', () => { throw new Error('ipc failed'); }],
  ];
  const spawners: Array<[string, typeof doSpawn | typeof doSpawnFromScreen]> = [
    ['bootstrap', doSpawn], ['sessions screen', doSpawnFromScreen],
  ];
  const cases = spawners.flatMap(([from, spawn]) => failures.map(([how, end]) => ({ from, spawn, how, end })));

  async function failMidSpawn(spawn: typeof cases[number]['spawn'], end: () => unknown): Promise<void> {
    const started = deferred();
    const finish = deferred();
    main.ptySpawn = async () => { started.resolve(); await finish.promise; return end(); };
    const spawning = spawn('mock', '/repo', undefined, undefined, 'mine');
    await started.promise;
    await refreshSessions();
    expect(listed()).toEqual(['mine', 'stays']);
    main.pushData('mine', 'early output\r\n');
    finish.resolve();
    expect(await spawning).toBeFalsy();
  }

  it.each(cases)('leaves no row or view when it $how ($from)', async ({ spawn, end }) => {
    await failMidSpawn(spawn, end);

    await vi.waitFor(() => expect(listed()).toEqual(['stays']));
    expect(getTerminalManager()!.hasTerminal('mine')).toBe(false);
    expect(getTerminalManager()!.getOutputBuffer().getLastLines('mine', 5)).toEqual([]);
  });

  it('shows only the new output when the same id is started again before main answered', async () => {
    const preview = () => getTerminalManager()!.getOutputBuffer().getLastLines('mine', 5);
    main.holdLoads();
    main.ptySpawn = async id => { main.pushData(id, 'dead attempt\r\n'); return { success: false }; };
    expect(await doSpawn('mock', '/repo', undefined, undefined, 'mine')).toBe(false);
    expect(preview()).toEqual(['dead attempt']);

    main.ptySpawn = async id => { main.pushData(id, 'new attempt\r\n'); main.add(id); return { success: true }; };
    expect(await doSpawn('mock', '/repo', undefined, undefined, 'mine')).toBe(true);
    main.resumeLoads();
    await refreshSessions();

    expect(listed()).toEqual(['mine', 'stays']);
    expect(preview()).toEqual(['new attempt']);
  });

  it.each(failures)('keeps the session, unkilled, when the call %s but main does have it', async (_how, end) => {
    const ptyKill = vi.fn(async () => ({ success: true }));
    (window as any).gamepadCli.ptyKill = ptyKill;
    await failMidSpawn(doSpawn, () => { main.add('mine'); return end(); });
    await vi.waitFor(() => expect(getTerminalManager()!.isListCurrent()).toBe(true));
    await settle();

    expect(listed()).toEqual(['mine', 'stays']);
    expect(ptyKill).not.toHaveBeenCalled();
    shown.length = 0;
    getTerminalManager()!.ensureTerminal('mine'); // what selecting the row does
    expect(getTerminalManager()!.hasTerminal('mine')).toBe(true);
    expect(shown.join('')).toContain('early output');
  });
});

describe('a live session never vanishes because of an outdated or missing answer', () => {
  it('keeps a session adopted while an older list was on its way', async () => {
    main.holdLoads();
    const older = refreshSessions();
    const oldAnswer = await main.heldLoad(0);
    main.resumeLoads();
    main.add('fresh');
    main.pushSpawned('fresh');
    await settle();
    oldAnswer.release();
    await older;
    await settle();

    expect(listed()).toEqual(['fresh', 'stays']);
    expect(getTerminalManager()!.hasTerminal('fresh')).toBe(true);
  });

  it('keeps a session this window is spawning, before and after main knows it', async () => {
    const spawning = deferred();
    const started = deferred();
    main.ptySpawn = async id => { started.resolve(); await spawning.promise; main.add(id); return { success: true }; };
    const spawn = doSpawn('mock', '/repo', undefined, undefined, 'mine');
    await started.promise;
    await refreshSessions(); // main does not list it yet
    expect(getTerminalManager()!.hasTerminal('mine')).toBe(true);

    main.holdLoads();
    const older = refreshSessions();
    const oldAnswer = await main.heldLoad(0);
    main.resumeLoads();
    spawning.resolve();
    expect(await spawn).toBe(true);
    oldAnswer.release();
    await older;

    expect(listed()).toEqual(['mine', 'stays']);
    expect(getTerminalManager()!.hasTerminal('mine')).toBe(true);
  });

  it.each([['the bootstrap refresh', refreshSessions], ['the sessions screen load', loadSessionsData]])(
    'keeps the list when %s fails', async (_name, refresh) => {
      main.holdLoads();
      const failing = refresh();
      (await main.heldLoad(0)).fail();
      await failing;

      expect(listed()).toEqual(['stays']);
    },
  );

  it('does not bring a closed session back when the load after its removal fails', async () => {
    main.add('ghost');
    await refreshSessions();
    main.holdLoads();
    main.remove('ghost');
    const failing = refreshSessions();
    const answer = await main.heldLoad(0);
    main.pushRemoved('ghost');
    answer.fail();
    (await main.heldLoad(1)).fail();
    await failing;
    await settle();

    expect(listed()).toEqual(['stays']);
  });
});
