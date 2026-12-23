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

describe('SessionCard row cells', () => {
  it('keeps the preview a sibling of the info cell at every depth', () => {
    for (const depth of [0, 1, 3]) {
      const w = mount(SessionCard, { props: cardProps({ depth, previewSource: () => ['out'] }) });
      const row = w.get('.session-card').element;
      const info = w.get('.session-card__info').element;
      const preview = w.get('.session-card__preview').element;

      expect(info.parentElement).toBe(row);
      expect(preview.parentElement).toBe(row);
      expect(info.contains(preview)).toBe(false);
      expect(row.getAttribute('style')).toContain(`--row-depth: ${depth}`);
    }
  });

  it('has no preview cell in a compact list', () => {
    const w = mount(SessionCard, { props: cardProps() });
    expect(w.find('.session-card__preview').exists()).toBe(false);
  });

  it('holds the column with a placeholder when the row has nothing to tail', () => {
    const w = mount(SessionCard, { props: cardProps({ previewPlaceholder: 'select to preview' }) });
    expect(w.get('.session-card__preview').text()).toBe('select to preview');
  });

  it('says so when a previewing row has no output yet', () => {
    const w = mount(SessionCard, { props: cardProps({ previewSource: () => [] }) });
    expect(w.get('.session-card__preview').text()).toBe('No output yet');
  });

  it('names the grid instead of "No output yet" when a grid owns the output', () => {
    const w = mount(SessionCard, { props: cardProps({ previewSource: () => [], isInGrid: true, gridNumber: 2 }) });
    expect(w.get('.session-card__preview').text()).toBe('Shown in Grid 2');
  });

  it('selects the row when the preview is clicked', async () => {
    const w = mount(SessionCard, { props: cardProps({ previewSource: () => ['out'] }) });
    await w.get('.session-card__preview').trigger('click');
    expect(w.emitted('click')).toEqual([['s1']]);
  });
});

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

describe('SessionCard on a startup choice', () => {
  it('reads Waiting while the CLI waits for an answer, although its pipeline state is idle', async () => {
    const session = { id: 's1', name: 'worker', cliType: 'claude-code', blockedOn: 'startup-prompt' };
    const w = mount(SessionCard, { props: cardProps({ session }) });
    expect(w.find('[title="⏳ Waiting"]').exists()).toBe(true);
    await w.setProps({ session: { ...session, blockedOn: undefined } } as never);
    expect(w.find('[title="⏳ Waiting"]').exists()).toBe(false);
  });
});
