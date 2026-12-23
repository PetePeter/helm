/**
 * The session row's "<lead> +N": on every member's row, active or not, and
 * absent when the session works its plan alone.
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import SessionList from '../../../renderer/components/sidebar/SessionList.vue';
import { state } from '../../../renderer/state.js';

const session = (id: string, name: string) => ({ id, name, cliType: 'claude-code', processId: 1 });
const claims = (...ids: string[]) => ids.map((sessionId, i) => ({ sessionId, claimedAt: i + 1 }));

function mountList() {
  return mount(SessionList, {
    props: {
      hasSessions: true,
      groups: [{ dirPath: '/repo', displayName: '/repo', collapsed: false, sessions: state.sessions }],
      directories: [],
      navIndexMap: new Map(),
      activeFocus: 'sessions',
      focusedNavItem: null,
      focusColumn: 0 as const,
      activeSessionId: 'a',
      editingSessionId: null,
      sessionStates: new Map(),
      sessionActivityLevels: new Map(),
      artifactCounts: new Map(),
      workingPlanLabels: new Map([['a', '🗺️ P-1 · Shared']]),
      workingPlanTooltips: new Map(),
      pendingSchedules: new Map(),
      gridSessions: new Set<string>(),
      llmNotifications: new Map(),
      getCliDisplayName: (c: string) => c,
      resolveGroupDisplayName: (p: string) => p,
      sessionShortcutMap: new Map(),
    },
  });
}
const badge = (w: ReturnType<typeof mountList>, id: string) => w.find(`[data-session-id="${id}"] .plan-team`);

describe('session row plan team', () => {
  beforeEach(() => {
    state.workingPlanClaims.clear();
    state.sessions = [session('a', 'Alpha'), session('b', 'Beta'), session('c', 'Gamma'), session('d', 'Delta')];
  });

  it('shows the lead and the count on every member row, and nothing on the others', async () => {
    for (const id of ['a', 'b', 'c']) state.workingPlanClaims.set(id, claims('b', 'a', 'c'));
    const w = mountList();
    for (const id of ['a', 'b', 'c']) expect(badge(w, id).text()).toBe('Beta +2');
    expect(badge(w, 'd').exists()).toBe(false);

    // The lead leaves: the next one leads, the leaver's row clears.
    state.workingPlanClaims.delete('b');
    for (const id of ['a', 'c']) state.workingPlanClaims.set(id, claims('a', 'c'));
    await nextTick();
    expect(badge(w, 'c').text()).toBe('Alpha +1');
    expect(badge(w, 'b').exists()).toBe(false);
  });

  it('leaves a lone session row as it was', () => {
    const w = mountList();
    expect(w.find('.plan-team').exists()).toBe(false);
    expect(w.get('[data-session-id="a"] .session-working-plan').text()).toBe('🗺️ P-1 · Shared');
  });

  it('follows a rename, and names a closed lead "Unknown session"', async () => {
    state.workingPlanClaims.set('a', claims('b', 'a'));
    const w = mountList();
    state.sessions = state.sessions.map(s => s.id === 'b' ? { ...s, name: 'Renamed' } : s);
    await nextTick();
    expect(badge(w, 'a').text()).toBe('Renamed +1');
    state.sessions = state.sessions.filter(s => s.id !== 'b');
    await nextTick();
    expect(badge(w, 'a').text()).toBe('Unknown session +1');
  });
});
