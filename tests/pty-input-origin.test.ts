import { ProfileRuntimeRegistry } from '../src/session/profile-runtime-registry.js';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

const handlers = new Map<string, Function>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: Function) => {
      handlers.set(channel, handler);
    }),
  },
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/session/initial-prompt.js', () => ({
  scheduleInitialPrompt: vi.fn(() => null),
}));

import { setupPtyHandlers } from '../src/electron/ipc/pty-handlers.js';
import { TimeTracker, type TimeSlot } from '../src/session/time-tracker.js';

class MockPtyManager extends EventEmitter {
  write = vi.fn();
  setActivityMarker = vi.fn();
  setWriteGate = vi.fn();
  setDeliveryGate = vi.fn();
  kill = vi.fn();
  resize = vi.fn();
  getReplay = vi.fn(() => 'first line\r\nsecond line');
  on = vi.fn((event: string, listener: Function) => {
    super.on(event, listener);
    return this;
  });
}

class MockStateDetector extends EventEmitter {
  markActive = vi.fn();
  markResizing = vi.fn();
  markSwitching = vi.fn();
  processOutput = vi.fn();
  isHooked = vi.fn(() => false);
  removeSession = vi.fn();
  on = vi.fn((event: string, listener: Function) => {
    super.on(event, listener);
    return this;
  });
}

function setup(onPtyInput = vi.fn(), isHandoverPending = (_id: string) => false) {
  handlers.clear();
  const ptyManager = new MockPtyManager();
  const stateDetector = new MockStateDetector();
  const session = { id: 's1', interactionChannel: 'remote', frozen: false };
  const sessionManager = {
    getSession: vi.fn((id: string) => id === 's1' ? session : null),
    updateSession: vi.fn((_id: string, patch: object) => Object.assign(session, patch)),
    removeSession: vi.fn(),
  };
  const pipelineQueue = new EventEmitter();
  const childWindow = { isDestroyed: () => false, webContents: { send: vi.fn() } };
  const windowManager = {
    getWindowForSession: vi.fn(() => childWindow),
    getWindowIdForSession: vi.fn(() => undefined),
    isSessionOwnedByWebContents: vi.fn(() => true),
  };
  let activeProfileId = 'admin';
  const runtimeRegistry = new ProfileRuntimeRegistry([{ userProfileId: 'admin', sessionManager: { ...sessionManager, hasSession: (id: string) => id === 's1' }, patternMatcher: Object.assign(new EventEmitter(), { processOutput: vi.fn() }), startupPromptWatcher: { processOutput: vi.fn(), removeSession: vi.fn() }, choicePromptWatcher: { processOutput: vi.fn() }, timeTracker: { noteAiActivity: vi.fn() } } as any], () => activeProfileId);

  setupPtyHandlers(
    ptyManager as any,
    stateDetector as any,
    sessionManager as any,
    pipelineQueue as any,
    windowManager as any,
    undefined,
    undefined,
    onPtyInput,
    undefined,
    undefined,
    isHandoverPending,
    runtimeRegistry as any,
  );

  return {
    ptyManager, stateDetector, sessionManager, onPtyInput, windowManager, childWindow, runtimeRegistry,
    switchProfile: (profileId: string) => { activeProfileId = profileId; },
  };
}

describe('pty:write input origin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps remote affinity for programmatic writes', async () => {
    const { ptyManager, stateDetector, sessionManager, onPtyInput } = setup();

    await handlers.get('pty:write')?.({}, 's1', 'hello', { inputOrigin: 'programmatic' });

    expect(ptyManager.write).toHaveBeenCalledWith('s1', 'hello', 'system');
    // Activity marking moved into PtyManager.write, so it is not the handler's
    // job any more — proven against a real manager in pty-write-activity.test.ts.
    expect(stateDetector.markActive).not.toHaveBeenCalled();
    expect(sessionManager.updateSession).not.toHaveBeenCalledWith('s1', { interactionChannel: 'desktop' });
    expect(onPtyInput).not.toHaveBeenCalled();
  });

  it('reports a PTY manager write rejection instead of returning success', async () => {
    const { ptyManager } = setup();
    ptyManager.write.mockReturnValue(false);

    const result = await handlers.get('pty:write')?.({}, 's1', 'register mcp');

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('could not accept') });
  });

  it('clears remote affinity when the user writes in the terminal', async () => {
    const { sessionManager, onPtyInput } = setup();

    await handlers.get('pty:write')?.({}, 's1', 'typed');

    expect(sessionManager.updateSession).toHaveBeenCalledWith('s1', { interactionChannel: 'desktop' });
    expect(onPtyInput).toHaveBeenCalledWith('s1', 'typed');
  });

  // Regression: clicking a terminal took a conversation held on the phone back to the desktop.
  it.each([
    ['a focus report', '\x1b[I'],
    ['a mouse report', '\x1b[<0;12;5M'],
    ['a colour answer', '\x1b]11;rgb:1e1e/1e1e/1e1e\x07'],
  ])('keeps remote affinity for %s the terminal sends by itself', async (_name, data) => {
    const { ptyManager, sessionManager } = setup();

    await handlers.get('pty:write')?.({}, 's1', data);

    expect(ptyManager.write).toHaveBeenCalledWith('s1', data, 'input');
    expect(sessionManager.getSession('s1').interactionChannel).toBe('remote');
  });

  it.each([
    ['a paste', '\x1b[200~pasted\x1b[201~'],
    ['a key next to a report', '\x1b[Ia'],
  ])('clears remote affinity for %s', async (_name, data) => {
    const { sessionManager } = setup();

    await handlers.get('pty:write')?.({}, 's1', data);

    expect(sessionManager.getSession('s1').interactionChannel).toBe('desktop');
  });

  it('Enter typed by the user restarts the session timer; plain typing and programmatic writes do not', async () => {
    const { sessionManager } = setup();
    const stamped = () => sessionManager.updateSession.mock.calls.filter(([, patch]) => 'lastPromptAt' in patch);

    await handlers.get('pty:write')?.({}, 's1', 'typing');
    await handlers.get('pty:write')?.({}, 's1', 'pasted\r', { inputOrigin: 'programmatic' });
    expect(stamped()).toHaveLength(0);

    await handlers.get('pty:write')?.({}, 's1', '\r');
    expect(stamped()).toHaveLength(1);
    expect(typeof stamped()[0][1].lastPromptAt).toBe('number');
    expect(stamped()[0][1]).toMatchObject({ lastUserPromptAt: expect.any(Number), lastUserPromptSource: 'terminal' });
  });

  it('Enter in a hooked session leaves the cache timer to the UserPromptSubmit hook', async () => {
    const { sessionManager } = setup();
    sessionManager.updateSession('s1', { hooked: true });
    sessionManager.updateSession.mockClear();

    await handlers.get('pty:write')?.({}, 's1', '\r');

    const patches = sessionManager.updateSession.mock.calls.map(([, patch]) => patch);
    expect(patches.some(patch => 'lastPromptAt' in patch)).toBe(false);
    expect(patches).toContainEqual(expect.objectContaining({ lastUserPromptSource: 'terminal' }));
  });

  it('arms AI time for an accepted terminal Enter, but not plain typing or a frozen write', async () => {
    const now = Date.now();
    const persisted: TimeSlot[] = [];
    const tracker = new TimeTracker({
      persistence: {
        append: slots => persisted.push(...slots),
        load: (from, to) => persisted.filter(slot => slot.start >= from && slot.start < to),
        saveBaselines: () => {},
        loadBaselines: () => null,
      },
      resolve: id => id === 's1' ? { projectKey: 'p1', projectName: 'Project', dir: 'C:/work' } : null,
      now: () => now,
    });
    const { ptyManager, sessionManager } = setup((sessionId, data) => tracker.recordTerminalInput(sessionId, data));
    const aiSlots = () => tracker.query(0, Number.MAX_SAFE_INTEGER).filter(slot => slot.kind === 'ai');

    await handlers.get('pty:write')?.({}, 's1', 'typing');
    expect(aiSlots()).toHaveLength(0);

    await handlers.get('pty:write')?.({}, 's1', '\r');
    expect(aiSlots()).toHaveLength(1);

    sessionManager.getSession('s1').frozen = true;
    ptyManager.write.mockReturnValue(false);
    await handlers.get('pty:write')?.({}, 's1', '\r');
    expect(aiSlots()).toHaveLength(1);
  });

  // Regression: the renderer's keydown gate missed pastes, so the user could
  // still type into a session waiting on its compaction handover.
  it('drops user input while a handover is pending, but not programmatic writes', async () => {
    const { ptyManager, onPtyInput } = setup(vi.fn(), id => id === 's1');

    const result = await handlers.get('pty:write')?.({}, 's1', 'pasted text');
    await handlers.get('pty:write')?.({}, 's1', 'chip', { inputOrigin: 'programmatic' });

    expect(result).toMatchObject({ success: false });
    expect(ptyManager.write).toHaveBeenCalledTimes(1);
    expect(ptyManager.write).toHaveBeenCalledWith('s1', 'chip', 'system');
    expect(onPtyInput).not.toHaveBeenCalled();
  });

  it('rejects input from a renderer that does not own the session', async () => {
    const { ptyManager, windowManager } = setup();
    windowManager.isSessionOwnedByWebContents.mockReturnValue(false);

    await handlers.get('pty:write')?.({ sender: { id: 22 } }, 's1', 'stale renderer input');

    expect(ptyManager.write).not.toHaveBeenCalled();
  });

  it('returns main-process PTY replay only to the current renderer owner', async () => {
    const { ptyManager, windowManager } = setup();
    const attach = handlers.get('terminal:attach')!;

    expect(attach({ sender: { id: 7 } }, 's1')).toEqual({
      success: true,
      replay: 'first line\r\nsecond line',
    });

    windowManager.isSessionOwnedByWebContents.mockReturnValue(false);
    expect(attach({ sender: { id: 8 } }, 's1')).toEqual({
      success: false,
      error: 'Renderer does not own session',
    });
    expect(ptyManager.getReplay).toHaveBeenCalledTimes(1);
  });

  it('denies old-profile terminal access and output after a profile switch', async () => {
    const { ptyManager, windowManager, childWindow, switchProfile } = setup();
    const attach = handlers.get('terminal:attach')!;
    const write = handlers.get('pty:write')!;

    expect(attach({}, 's1')).toMatchObject({ success: true });
    expect(write({}, 's1', 'same-profile input')).toMatchObject({ success: true });
    ptyManager.emit('data', 's1', 'same-profile output');
    expect(childWindow.webContents.send).toHaveBeenCalledWith('pty:data', 's1', 'same-profile output');

    vi.clearAllMocks();
    switchProfile('member');

    expect(attach({}, 's1')).toMatchObject({ success: false });
    expect(write({}, 's1', 'cross-profile input')).toMatchObject({ success: false });
    expect(ptyManager.write).not.toHaveBeenCalled();
    ptyManager.emit('data', 's1', 'cross-profile output');
    expect(childWindow.webContents.send).not.toHaveBeenCalled();
    expect(windowManager.getWindowForSession).not.toHaveBeenCalled();
  });
});
