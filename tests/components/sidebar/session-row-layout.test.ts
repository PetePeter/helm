/**
 * Row structure the list's layout and navigation rely on, through the real
 * SessionCard and SessionList: a row is an info cell plus, in a previewing list,
 * a preview cell that is a SIBLING of it (so an indent applied to the info cell
 * can never move the preview), and the row root is the one navigation anchor.
 * jsdom has no layout, so this guards the structure, not the pixels.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import SessionCard from '../../../renderer/components/sidebar/SessionCard.vue';
import SessionList from '../../../renderer/components/sidebar/SessionList.vue';

function cardProps(extra: Record<string, unknown> = {}) {
  return {
    session: { id: 's1', name: 'worker', cliType: 'claude-code' },
    navIndex: 3,
    displayName: 'worker',
    isFocused: false,
    focusColumn: 0,
    isActive: false,
    isEditing: false,
    sessionState: 'idle',
    activityLevel: 'idle',
    unreadChatCount: 0,
    pendingSubagents: 0,
    artifactCount: 0,
    workingPlanLabel: '',
    workingPlanTooltip: '',
    ...extra,
  } as never;
}

describe('SessionList navigation anchors', () => {
  it('puts exactly one data-session-id and data-nav-index on each row, so focus and flights find one element', () => {
    const w = mount(SessionList, {
      props: {
        hasSessions: true,
        groups: [{ dirPath: '/repo', displayName: 'repo', collapsed: false, sessions: [
          { id: 'a', name: 'A', cliType: 'claude-code' },
          { id: 'b', name: 'B', cliType: 'claude-code', depth: 2 },
        ] }],
        directories: [],
        navIndexMap: new Map([['/repo', 0], ['a', 1], ['b', 2]]),
        activeFocus: 'sessions',
        focusedNavItem: null,
        focusColumn: 0,
        activeSessionId: null,
        editingSessionId: null,
        sessionStates: new Map(),
        sessionActivityLevels: new Map(),
        artifactCounts: new Map(),
        workingPlanLabels: new Map(),
        workingPlanTooltips: new Map(),
        pendingSchedules: new Map(),
        gridSessions: new Set(),
        llmNotifications: new Map(),
        getCliDisplayName: (c: string) => c,
        resolveGroupDisplayName: (p: string) => p,
        sessionShortcutMap: new Map(),
      },
    });

    expect(w.findAll('[data-session-id]').map(el => el.attributes('data-session-id'))).toEqual(['a', 'b']);
    expect(w.findAll('.session-card').map(el => el.attributes('data-nav-index'))).toEqual(['1', '2']);
    // Both rows, whatever their depth, carry a preview cell.
    expect(w.findAll('.session-card__preview')).toHaveLength(2);
  });
});

describe('SessionCard on an open choice', () => {
  it.each(['startup-prompt', 'choice-prompt'])('reads Waiting at a %s, although its pipeline state is idle', async (blockedOn) => {
    const session = { id: 's1', name: 'worker', cliType: 'claude-code', blockedOn };
    const w = mount(SessionCard, { props: cardProps({ session }) });
    expect(w.find('[title="⏳ Waiting"]').exists()).toBe(true);
    await w.setProps({ session: { ...session, blockedOn: undefined } } as never);
    expect(w.find('[title="⏳ Waiting"]').exists()).toBe(false);
  });
});
