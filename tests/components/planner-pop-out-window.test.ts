/**
 * The detached planner follows plan changes in any folder: opened on a
 * worktree it lists the whole project's plans, whose changes name the
 * project's folder.
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import PlannerPopOutWindow from '../../renderer/components/PlannerPopOutWindow.vue';
import { planListState } from '../../renderer/plans/plan-list-state.js';
import type { PlanItem } from '../../src/types/plan.js';

const PROJECT = '/repo';
const WORKTREE = '/repo.worktrees/lane';
const sharedBy = (...ids: string[]): PlanItem => ({
  id: 'p1', humanId: 'P-1', dirPath: PROJECT, title: 'Shared', description: '', status: 'coding', createdAt: 0, updatedAt: 0,
  sessionId: ids[0], sessionClaims: ids.map((sessionId, i) => ({ sessionId, claimedAt: i })),
});

let items: PlanItem[];
let planChanged: ((dirPath: string) => void) | undefined;
let planList: ReturnType<typeof vi.fn>;
let sessions: Array<{ id: string; name: string; cliType: string; processId: number }>;
let loadSessions: ReturnType<typeof vi.fn>;
let sessionUpdated: ((session: { id: string; name?: string }) => void) | undefined;
let sessionSpawned: ((session: { id: string; name: string }) => void) | undefined;
let sessionRemoved: ((sessionId: string) => void) | undefined;
let onPlanChangedMock: ReturnType<typeof vi.fn>;
let onSessionUpdatedMock: ReturnType<typeof vi.fn>;
let onSessionSpawnedMock: ReturnType<typeof vi.fn>;
let onSessionRemovedMock: ReturnType<typeof vi.fn>;
let eventUnsubscribers: Array<() => void>;
let focusListeners: Array<EventListenerOrEventListenerObject>;
let wrapper: VueWrapper | null = null;
const team = () => wrapper!.get('[data-plan-id="p1"] .plan-team').text();

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('PlannerPopOutWindow', () => {
  beforeEach(async () => {
    localStorage.clear();
    focusListeners = [];
    const addEventListener = window.addEventListener.bind(window);
    vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
      if (type === 'focus') focusListeners.push(listener);
      addEventListener(type, listener, options);
    });
    vi.stubGlobal('CSS', { escape: (value: string) => value }); // jsdom has none
    items = [sharedBy('a', 'b', 'c')];
    planList = vi.fn(async () => structuredClone(items));
    sessions = [['a', 'Alpha'], ['b', 'Beta'], ['c', 'Gamma']].map(([id, name]) => ({ id, name, cliType: 'claude-code', processId: 1 }));
    loadSessions = vi.fn(async () => structuredClone(sessions));
    (window as any).sessionStore = { load: loadSessions };
    onPlanChangedMock = vi.fn((cb: (dirPath: string) => void) => {
      planChanged = cb;
      const unsubscribe = () => { if (planChanged === cb) planChanged = undefined; };
      eventUnsubscribers.push(unsubscribe);
      return unsubscribe;
    });
    onSessionUpdatedMock = vi.fn((cb: (session: { id: string; name?: string }) => void) => {
      sessionUpdated = cb;
      const unsubscribe = () => { if (sessionUpdated === cb) sessionUpdated = undefined; };
      eventUnsubscribers.push(unsubscribe);
      return unsubscribe;
    });
    onSessionSpawnedMock = vi.fn((cb: (session: { id: string; name: string }) => void) => {
      sessionSpawned = cb;
      const unsubscribe = () => { if (sessionSpawned === cb) sessionSpawned = undefined; };
      eventUnsubscribers.push(unsubscribe);
      return unsubscribe;
    });
    onSessionRemovedMock = vi.fn((cb: (sessionId: string) => void) => {
      sessionRemoved = cb;
      const unsubscribe = () => { if (sessionRemoved === cb) sessionRemoved = undefined; };
      eventUnsubscribers.push(unsubscribe);
      return unsubscribe;
    });
    eventUnsubscribers = [];
    (window as any).gamepadCli = {
      sessionGetActive: async () => null,
      planList, planDeps: async () => [], planSequenceList: async () => [], planAttachmentHasAny: async () => ({}),
      onPlanChanged: onPlanChangedMock,
      onSessionUpdated: onSessionUpdatedMock,
      onSessionSpawned: onSessionSpawnedMock,
      onSessionRemoved: onSessionRemovedMock,
    };
    wrapper = mount(PlannerPopOutWindow, { props: { dirPath: WORKTREE }, attachTo: document.body });
    await flushPromises();
    planListState.view = 'list';
    await flushPromises();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    wrapper?.unmount();
    wrapper = null;
    for (const unsubscribe of eventUnsubscribers) unsubscribe();
    eventUnsubscribers = [];
    sessionUpdated = undefined;
    sessionSpawned = undefined;
    sessionRemoved = undefined;
    for (const listener of focusListeners) window.removeEventListener('focus', listener);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows the new lead when the change names the project folder, reloading once per burst', async () => {
    expect(team()).toBe('Alpha +2');
    planList.mockClear();
    items = [sharedBy('b', 'c')];
    planChanged?.(PROJECT);
    planChanged?.(PROJECT);
    await vi.advanceTimersByTimeAsync(60);
    expect(team()).toBe('Beta +1');
    expect(planList).toHaveBeenCalledTimes(1);
  });

  it('drops a pending reload when the window closes', async () => {
    planList.mockClear();
    const sessionLoadCount = loadSessions.mock.calls.length;
    planChanged?.(PROJECT);
    sessionUpdated?.({ id: 'a', name: 'Renamed' });
    wrapper!.unmount();
    wrapper = null;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60);
    expect(planList).not.toHaveBeenCalled();
    expect(loadSessions).toHaveBeenCalledTimes(sessionLoadCount);
  });

  it('refreshes during sustained session updates instead of postponing forever', async () => {
    const initialSessionLoads = loadSessions.mock.calls.length;
    for (let i = 0; i < 6; i++) {
      sessionUpdated?.({ id: 'a', name: `Alpha ${i}` });
      await vi.advanceTimersByTimeAsync(40);
    }

    expect(loadSessions).toHaveBeenCalledTimes(initialSessionLoads);
    await vi.advanceTimersByTimeAsync(10);
    await flushPromises();
    expect(loadSessions).toHaveBeenCalledTimes(initialSessionLoads + 1);
  });

  it('preserves a half-typed title while session names refresh', async () => {
    await wrapper.get('.pl-row[data-plan-id="p1"]').trigger('dblclick');
    const title = wrapper.get('.item-editor-label');
    await title.setValue('Half-typed title');

    sessions = sessions.map(session => session.id === 'a' ? { ...session, name: 'Alpha renamed' } : session);
    sessionUpdated?.({ id: 'a', name: 'Alpha renamed' });
    await vi.advanceTimersByTimeAsync(50);
    await flushPromises();

    expect((title.element as HTMLInputElement).value).toBe('Half-typed title');
  });

  describe('double click on a plan', () => {
    const editorOpen = () => wrapper!.find('.item-editor').exists();
    /**
     * One mouse press where the plan is: once the editor is open, its backdrop covers that spot.
     * As in a browser, the element gets a click only when press and release both landed on it.
     */
    async function press(plan: string, detail: number): Promise<void> {
      const underMouse = () => (wrapper!.find('.item-editor-backdrop').exists() ? wrapper!.get('.item-editor-backdrop') : wrapper!.get(plan)).element;
      const fire = async (target: Element, type: string) => {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail }));
        await flushPromises();
      };
      const pressed = underMouse();
      await fire(pressed, 'mousedown');
      const released = underMouse();
      await fire(released, 'mouseup');
      if (pressed === released) await fire(released, 'click');
    }

    it.each([
      ['list row', 'list', '.pl-row[data-plan-id="p1"]'],
      ['canvas node', 'canvas', '.plan-node[data-id="p1"]'],
    ] as const)('leaves the editor open on an already selected %s; a later single press on the backdrop closes it', async (_name, view, plan) => {
      planListState.view = view;
      await flushPromises();
      await press(plan, 1); // the planner selects its first plan on load
      expect(editorOpen()).toBe(true);
      await press(plan, 2);
      expect(editorOpen()).toBe(true);

      await press(plan, 1);
      expect(editorOpen()).toBe(false);
    });

    it('opens the editor on a row that was not selected', async () => {
      const ROW = '.pl-row[data-plan-id="p2"]';
      items = [sharedBy('a'), { ...sharedBy('b'), id: 'p2', humanId: 'P-2' }];
      planChanged?.(PROJECT);
      await vi.advanceTimersByTimeAsync(60);
      expect(wrapper!.get(ROW).attributes('aria-selected')).toBe('false');
      await press(ROW, 1);
      await press(ROW, 2);
      wrapper!.get(ROW).element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }));
      await flushPromises();
      expect(editorOpen()).toBe(true);
    });
  });

  it('refreshes a rename emitted while the initial session read is pending', async () => {
    wrapper!.unmount();
    wrapper = null;
    sessionUpdated = undefined;
    const firstRead = deferred<typeof sessions>();
    const initialSessions = structuredClone(sessions);
    loadSessions.mockImplementationOnce(() => firstRead.promise);

    wrapper = mount(PlannerPopOutWindow, { props: { dirPath: WORKTREE }, attachTo: document.body });
    await flushPromises();

    sessions = sessions.map(session => session.id === 'a' ? { ...session, name: 'Alpha renamed' } : session);
    sessionUpdated?.({ id: 'a', name: 'Alpha renamed' });
    firstRead.resolve(initialSessions);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(50);
    await flushPromises();

    expect(team()).toBe('Alpha renamed +2');
  });

  it('does not continue setup when unmounted during the initial session read', async () => {
    wrapper!.unmount();
    wrapper = null;
    sessionUpdated = undefined;
    loadSessions.mockClear();
    planList.mockClear();
    onSessionUpdatedMock.mockClear();
    const firstRead = deferred<typeof sessions>();
    loadSessions.mockImplementationOnce(() => firstRead.promise);

    wrapper = mount(PlannerPopOutWindow, { props: { dirPath: WORKTREE }, attachTo: document.body });
    await flushPromises();
    wrapper!.unmount();
    wrapper = null;
    const registrationsAtUnmount = onSessionUpdatedMock.mock.calls.length;

    firstRead.resolve(structuredClone(sessions));
    await flushPromises();

    expect(onSessionUpdatedMock).toHaveBeenCalledTimes(registrationsAtUnmount);
    expect(sessionUpdated).toBeUndefined();
    expect(planList).not.toHaveBeenCalled();
  });

  it('does not install session listeners after unmount during planner loading', async () => {
    wrapper!.unmount();
    wrapper = null;
    sessionUpdated = undefined;
    planList.mockClear();
    onSessionUpdatedMock.mockClear();
    const plannerRead = deferred<PlanItem[]>();
    planList.mockImplementationOnce(() => plannerRead.promise);

    wrapper = mount(PlannerPopOutWindow, { props: { dirPath: WORKTREE }, attachTo: document.body });
    await flushPromises();
    expect(planList).toHaveBeenCalledOnce();
    wrapper!.unmount();
    wrapper = null;
    const registrationsAtUnmount = onSessionUpdatedMock.mock.calls.length;

    plannerRead.resolve(structuredClone(items));
    await flushPromises();

    expect(onSessionUpdatedMock).toHaveBeenCalledTimes(registrationsAtUnmount);
    expect(sessionUpdated).toBeUndefined();
  });

  it('keeps the newest sessions when overlapping loads finish in reverse order', async () => {
    loadSessions.mockClear();
    const older = deferred<typeof sessions>();
    const newer = deferred<typeof sessions>();
    const olderSessions = sessions.map(session => ({ ...session, name: 'Older name' }));
    const newerSessions = sessions.map(session => ({ ...session, name: 'Newer name' }));
    loadSessions.mockImplementationOnce(() => older.promise).mockImplementationOnce(() => newer.promise);

    window.dispatchEvent(new Event('focus'));
    sessionUpdated?.({ id: 'a', name: 'Newer name' });
    await vi.advanceTimersByTimeAsync(50);
    expect(loadSessions).toHaveBeenCalledTimes(2);

    newer.resolve(newerSessions);
    await flushPromises();
    expect(team()).toBe('Newer name +2');

    older.resolve(olderSessions);
    await flushPromises();
    expect(team()).toBe('Newer name +2');
  });

  it('shows progress when every read is slower than the reload interval', async () => {
    loadSessions.mockImplementation(() => {
      const snapshot = structuredClone(sessions);
      return new Promise(resolve => setTimeout(() => resolve(snapshot), 600));
    });
    sessions = sessions.map(session => session.id === 'a' ? { ...session, name: 'Alpha renamed' } : session);

    for (let i = 0; i < 30; i++) {
      sessionUpdated?.({ id: 'a' });
      await vi.advanceTimersByTimeAsync(40);
    }

    expect(team()).toBe('Alpha renamed +2');
  });

  it('applies a finished read while a newer one is pending, and drops older ones after it', async () => {
    const reads = [deferred<typeof sessions>(), deferred<typeof sessions>(), deferred<typeof sessions>()];
    const named = (name: string) => sessions.map(session => ({ ...session, name }));
    for (const read of reads) loadSessions.mockImplementationOnce(() => read.promise);
    for (const _ of reads) window.dispatchEvent(new Event('focus'));

    reads[1].resolve(named('Second'));
    await flushPromises();
    expect(team()).toBe('Second +2');

    reads[0].resolve(named('First'));
    await flushPromises();
    expect(team()).toBe('Second +2');

    reads[2].resolve(named('Third'));
    await flushPromises();
    expect(team()).toBe('Third +2');
  });
});
