/**
 * SessionList focus tests — regression guard for the highlight/terminal desync.
 *
 * Root cause of the historical bug: the sidebar highlight was rendered from a
 * stored numeric index into the (reorderable) navList. When navList was
 * reordered/rebuilt (activity re-sort, spawn, close) the index silently pointed
 * at a different card than the active terminal — realigning only after cycling
 * all the way around. The fix renders the highlight from the identity-based
 * focusedNavItem instead, which cannot drift on reorder.
 *
 * These tests lock in identity-based highlighting.
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, it, expect } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import SessionList from '../../../renderer/components/sidebar/SessionList.vue';
import { state } from '../../../renderer/state.js';
import { sessionsState } from '../../../renderer/stores/sessions-screen.js';

// ---------------------------------------------------------------------------

const CardStub = {
  props: ['isFocused', 'isActive', 'session', 'navIndex'],
  template: '<div class="card" :data-id="session.id" :data-nav-index="navIndex" :class="{ focused: isFocused, active: isActive }"></div>',
};

const mountedWrappers: VueWrapper[] = [];

function mountList(overrides: Record<string, unknown> = {}) {
  const props = {
    hasSessions: true,
    groups: [
      {
        dirPath: '/repo',
        collapsed: false,
        sessions: [
          { id: 'sA', name: 'A', cliType: 'claude' },
          { id: 'sB', name: 'B', cliType: 'claude' },
        ],
      },
    ],
    directories: [],
    navIndexMap: new Map<string, number>([['/repo', 1], ['sA', 2], ['sB', 3]]),
    activeFocus: 'sessions',
    focusedNavItem: { id: 'sB', type: 'session-card' } as { id: string; type: string } | null,
    focusColumn: 0 as 0 | 1 | 2 | 3 | 4,
    activeSessionId: 'sB' as string | null,
    editingSessionId: null as string | null,
    sessionStates: new Map<string, string>(),
    sessionActivityLevels: new Map<string, string>(),
    artifactCounts: new Map<string, number>(),
    workingPlanLabels: new Map<string, string>(),
    workingPlanTooltips: new Map<string, string>(),
    pendingSchedules: new Map<string, string>(),
    gridSessions: new Set<string>(),
    llmNotifications: new Map(),
    getCliDisplayName: (t: string) => t,
    resolveGroupDisplayName: (p: string) => p,
    sessionShortcutMap: new Map<string, number>(),
    ...overrides,
  };
  const wrapper = mount(SessionList, {
    props,
    global: {
      stubs: {
        SessionGroup: {
          props: ['navIndex'],
          template: '<div class="group-header" :data-nav-index="navIndex"><slot /></div>',
        },
        SessionCard: CardStub,
      },
    },
  });
  mountedWrappers.push(wrapper);
  return wrapper;
}

describe('SessionList highlight rendering', () => {
  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) wrapper.unmount();
    state.sessions = [];
    state.activeSessionId = null;
    sessionsState.showHiddenSessions = false;
    sessionsState.activeFocus = 'sessions';
    sessionsState.sessionsFocusIndex = 0;
  });

  it('shows the hidden footer link while any session is hidden, even the active one', async () => {
    state.sessions = [{ id: 'hidden', name: 'Hidden', cliType: 'claude-code', processId: 1, hidden: true }];
    state.activeSessionId = null;
    const w = mountList();

    expect(w.get('.session-list-hidden-toggle').text()).toBe('Show hidden (1)');
    await w.get('.session-list-hidden-toggle').trigger('click');
    expect(sessionsState.showHiddenSessions).toBe(true);

    state.activeSessionId = 'hidden';
    await nextTick();
    expect(sessionsState.showHiddenSessions).toBe(true);
    expect(w.get('.session-list-hidden-toggle').text()).toBe('Hide hidden (1)');
  });

  it('highlight follows the session identity across a navList reorder (regression)', async () => {
    const w = mountList();
    expect(w.get('[data-id="sB"]').classes()).toContain('focused');

    // Reorder the group's sessions — the historical index-based highlight would
    // now point at the wrong card; identity-based highlight must still track sB.
    await w.setProps({
      groups: [
        {
          dirPath: '/repo',
          collapsed: false,
          sessions: [
            { id: 'sB', name: 'B', cliType: 'claude' },
            { id: 'sA', name: 'A', cliType: 'claude' },
          ],
        },
      ],
    });
    await nextTick();

    expect(w.get('[data-id="sB"]').classes()).toContain('focused');
    expect(w.get('[data-id="sA"]').classes()).not.toContain('focused');
  });

  it('does not scroll the sessions list when another zone owns focus', async () => {
    sessionsState.activeFocus = 'spawn';
    sessionsState.sessionsFocusIndex = 0;
    const w = mountList();
    const focused = w.get('[data-nav-index="3"]').element as HTMLElement;
    const list = stubBelowViewport(w.get('.sessions-list').element as HTMLElement, focused);

    sessionsState.sessionsFocusIndex = 3;
    await nextTick();

    expect(list.scrollTop).toBe(0);
  });
});

/** jsdom has no layout: put `row` 40px below the list's visible box. */
function stubBelowViewport(list: HTMLElement, row: HTMLElement): HTMLElement {
  list.getBoundingClientRect = () => ({ top: 0, bottom: 200 } as DOMRect);
  row.getBoundingClientRect = () => ({ top: 200, bottom: 240 } as DOMRect);
  return list;
}
