import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { ActiveProfileRuntimeView } from '../src/electron/active-profile-runtime.js';
import { registerSessionWindowRouting } from '../src/electron/ipc/session-window-routing.js';

function makeWindow(id: number, destroyed = false) {
  return {
    id,
    isDestroyed: vi.fn(() => destroyed),
    webContents: { send: vi.fn() },
  } as any;
}

describe('session window routing', () => {
  it('sends add and remove to main and planners, and sends each update once to its grid', () => {
    const sessions = new EventEmitter();
    const main = makeWindow(1);
    const planner = makeWindow(2);
    const destroyedPlanner = makeWindow(3, true);
    const gridWindow = makeWindow(4);
    const windowManager = {
      getMainWindow: () => main,
      getPlannerWindows: () => [planner, destroyedPlanner],
    };
    const grid = { windowForSession: vi.fn((id: string) => id === 'grid-session' ? gridWindow : undefined) };
    const stop = registerSessionWindowRouting(sessions as any, windowManager as any, grid as any);
    const added = { id: 'grid-session', name: 'Session' };

    sessions.emit('session:added', added);
    sessions.emit('session:updated', added);
    sessions.emit('session:removed', { session: added });

    expect(main.webContents.send.mock.calls).toEqual([
      ['session:spawned-externally', added],
      ['session:updated', added],
      ['session:removed', 'grid-session'],
    ]);
    expect(planner.webContents.send.mock.calls).toEqual(main.webContents.send.mock.calls);
    expect(destroyedPlanner.webContents.send).not.toHaveBeenCalled();
    expect(gridWindow.webContents.send.mock.calls).toEqual([['session:updated', added]]);
    stop();
  });

  it('only routes events from the active profile to open planner windows', () => {
    const profileOneSessions = new EventEmitter();
    const profileTwoSessions = new EventEmitter();
    const runtimeOne = { userProfileId: 'profile-one', sessionManager: profileOneSessions } as any;
    const runtimeTwo = { userProfileId: 'profile-two', sessionManager: profileTwoSessions } as any;
    const runtimeView = new ActiveProfileRuntimeView(runtimeOne);
    const main = makeWindow(1);
    const planners = [makeWindow(2), makeWindow(3)];
    const windowManager = { getMainWindow: () => main, getPlannerWindows: () => planners };
    const grid = { windowForSession: () => undefined };
    const stop = registerSessionWindowRouting(runtimeView.runtime.sessionManager as any, windowManager as any, grid as any);
    const event = { id: 'profile-session', name: 'Session' };

    profileTwoSessions.emit('session:added', event);
    expect(planners[0].webContents.send).not.toHaveBeenCalled();
    expect(planners[1].webContents.send).not.toHaveBeenCalled();

    profileOneSessions.emit('session:added', event);
    expect(planners[0].webContents.send).toHaveBeenCalledOnce();
    expect(planners[1].webContents.send).toHaveBeenCalledOnce();

    runtimeView.select(runtimeTwo);
    profileOneSessions.emit('session:updated', event);
    expect(planners[0].webContents.send).toHaveBeenCalledTimes(1);
    expect(planners[1].webContents.send).toHaveBeenCalledTimes(1);

    profileTwoSessions.emit('session:updated', event);
    expect(planners[0].webContents.send).toHaveBeenLastCalledWith('session:updated', event);
    expect(planners[1].webContents.send).toHaveBeenLastCalledWith('session:updated', event);
    stop();
  });
});
