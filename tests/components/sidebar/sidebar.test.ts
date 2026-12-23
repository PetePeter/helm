/**
 * Sidebar component tests — Phase 4 Vue SFC sidebar components.
 *
 * Tests all 11 sidebar components using @vue/test-utils mount().
 * Each component is tested for rendering, props reactivity, events, and interactions.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { getActivityColor } from '../../../renderer/state-colors.js';

// ============================================================================
// SessionCard
// ============================================================================

import SessionCard from '../../../renderer/components/sidebar/SessionCard.vue';
import { sessionsState } from '../../../renderer/stores/sessions-screen.js';

beforeEach(() => {
  sessionsState.stateDropdownSessionId = null;
  sessionsState.stateDropdownFocusIndex = 0;
  sessionsState.renameDraft = '';
  sessionsState.renameSelectionStart = 0;
  sessionsState.renameSelectionEnd = 0;
});

function makeCardProps(overrides: Record<string, any> = {}) {
  return {
    session: { id: 's1', name: 'test-session', cliType: 'claude-code', title: '' },
    navIndex: 2,
    sessionState: 'idle',
    activityLevel: 'active',
    displayName: 'Claude',
    artifactCount: 0,
    unreadChatCount: 0,
    todos: [],
    pendingSubagents: 0,
    workingPlanLabel: '',
    workingPlanTooltip: '',
    isActive: false,
    isFocused: false,
    focusColumn: 0,
    isEditing: false,
    ...overrides,
  };
}

describe('SessionCard', () => {
  it('renders session name and state label', () => {
    const w = mount(SessionCard, { props: makeCardProps() });
    expect(w.find('.session-name').text()).toBe('Claude');
    expect(w.find('.session-state-btn').attributes('title')).toContain('Idle');
  });

  it('shows activity dot with correct color', () => {
    const w = mount(SessionCard, { props: makeCardProps({ activityLevel: 'active' }) });
    const dot = w.find('.context-ring__dot');
    expect(dot.attributes('style')).toContain('rgb(68, 204, 68)');
  });

  it('shows inactive color', () => {
    const w = mount(SessionCard, { props: makeCardProps({ activityLevel: 'inactive' }) });
    const dot = w.find('.context-ring__dot');
    expect(dot.attributes('style')).toContain('rgb(68, 136, 255)');
  });

  it('shows idle (grey) color', () => {
    const w = mount(SessionCard, { props: makeCardProps({ activityLevel: 'idle' }) });
    const dot = w.find('.context-ring__dot');
    expect(dot.attributes('style')).toContain('rgb(85, 85, 85)');
  });

  it('adds active class when isActive', () => {
    const w = mount(SessionCard, { props: makeCardProps({ isActive: true }) });
    expect(w.find('.session-card').classes()).toContain('active');
  });

  it('adds focused class when isFocused', () => {
    const w = mount(SessionCard, { props: makeCardProps({ isFocused: true }) });
    expect(w.find('.session-card').classes()).toContain('focused');
  });

  it('shows the time since the last prompt as a stopwatch clock, ticking with the app tick', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 9, 18, 11, 0, 0));
      const now = Date.now();
      const w = mount(SessionCard, {
        props: makeCardProps({ session: { id: 's1', name: 'test-session', cliType: 'claude-code', title: '', lastPromptAt: now - 125_000, createdAt: now - 999_000 } }),
      });
      expect(w.find('.session-timer').text()).toBe('2:05');

      vi.setSystemTime(now + 5_000);
      const { state } = await import('../../../renderer/state.js');
      state.lastOutputTimes.set('__tick__', Date.now());
      await nextTick();
      expect(w.find('.session-timer').text()).toBe('2:10');
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts from the spawn time until a first prompt, and shows no clock for a peer row', () => {
    const now = Date.now();
    const spawned = mount(SessionCard, {
      props: makeCardProps({ session: { id: 's1', name: 'test-session', cliType: 'claude-code', title: '', createdAt: now - 61_000 } }),
    });
    expect(spawned.find('.session-timer').text()).toBe('1:01');

    const peer = mount(SessionCard, {
      props: makeCardProps({ session: { id: 's1', name: 'test-session', cliType: 'claude-code', title: '', createdAt: now - 61_000 }, hideTimers: true }),
    });
    expect(peer.find('.session-timer').exists()).toBe(false);
  });

  it('shows meta line when title differs from displayName', () => {
    const w = mount(SessionCard, {
      props: makeCardProps({
        session: { id: 's1', name: 'test', cliType: 'claude-code', title: 'Refactoring auth module' },
        displayName: 'Claude',
      }),
    });
    expect(w.find('.session-meta').text()).toBe('Refactoring auth module');
  });

  it('leaves line 2 empty when the title only repeats the displayName', () => {
    const w = mount(SessionCard, {
      props: makeCardProps({
        session: { id: 's1', name: 'Claude', cliType: 'claude-code', title: 'Claude' },
        displayName: 'Claude',
      }),
    });
    expect(w.get('.session-meta').text()).toBe('');
  });

  it('shows an outlined unread Chat count after the session name and hides it at zero', () => {
    const w = mount(SessionCard, { props: makeCardProps({ unreadChatCount: 3 }) });
    const name = w.get('.session-name');
    const badge = w.get('.session-chat-unread');

    expect(badge.text()).toBe('3 new');
    expect(badge.attributes('title')).toBe('3 new Chat messages');
    expect(name.element.compareDocumentPosition(badge.element) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

    const empty = mount(SessionCard, { props: makeCardProps({ unreadChatCount: 0 }) });
    expect(empty.find('.session-chat-unread').exists()).toBe(false);
  });

  it('shows an open-todo count chip after the session name and hides it when empty', () => {
    const w = mount(SessionCard, { props: makeCardProps({ todos: [1, 2, 3, 4].map(n => ({ id: `t${n}`, text: `t${n}`, status: 'open' as const, createdAt: n })) }) });
    const name = w.get('.session-name');
    const badge = w.get('.session-todo-count');

    expect(badge.text()).toBe('4');
    expect(badge.attributes('aria-label')).toBe('4 todos left');
    expect(name.element.compareDocumentPosition(badge.element) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(mount(SessionCard, { props: makeCardProps() }).find('.session-todo-count').exists()).toBe(false);
  });

  it('puts the terminal title on its own row between the name and the selected row\'s working plan', () => {
    const w = mount(SessionCard, {
      props: makeCardProps({
        session: { id: 's1', name: 'test', cliType: 'claude-code', title: 'Terminal title' },
        displayName: 'Session name',
        workingPlanLabel: '🗺️ Working plan',
        workingPlanTooltip: 'Working plan details',
        isActive: true,
      }),
    });
    const identityRow = w.find('.session-name-line');
    const meta = w.find('.session-meta');
    const plan = w.find('.session-working-plan');

    expect(identityRow.find('.session-meta').exists()).toBe(false);
    expect(meta.text()).toBe('Terminal title');
    expect(identityRow.element.compareDocumentPosition(meta.element) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(meta.element.compareDocumentPosition(plan.element) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });

  it('shows the mission instead of the terminal title when one is set', () => {
    const w = mount(SessionCard, {
      props: makeCardProps({
        session: {
          id: 's1', name: 'test', cliType: 'claude-code', title: 'Terminal title',
          mission: { text: 'Ship the ticker', setBy: 'ai', setAt: 1 },
        },
        displayName: 'Session name',
      }),
    });
    const meta = w.get('.session-meta');
    expect(meta.text()).toBe('Ship the ticker');
    expect(meta.attributes('title')).toBe('Ship the ticker');
  });

  it('keeps the terminal title row while renaming', () => {
    const w = mount(SessionCard, {
      props: makeCardProps({
        session: { id: 's1', name: 'test', cliType: 'claude-code', title: 'Terminal title' },
        displayName: 'Session name',
        isEditing: true,
      }),
    });

    expect(w.find('.session-meta').text()).toBe('Terminal title');
    expect(w.find('.session-rename-input').exists()).toBe(true);
  });

  it('shows rename input when isEditing', async () => {
    const w = mount(SessionCard, { props: makeCardProps({ isEditing: true }) });
    await nextTick();
    expect(w.find('.session-rename-input').exists()).toBe(true);
    expect(w.find('.session-rename-save').exists()).toBe(true);
    expect(w.find('.session-rename-cancel').exists()).toBe(true);
  });

  it('hides rename button when isEditing', () => {
    const w = mount(SessionCard, { props: makeCardProps({ isEditing: true }) });
    expect(w.find('.session-rename').exists()).toBe(false);
  });

  it('emits click on card click', async () => {
    const w = mount(SessionCard, { props: makeCardProps() });
    await w.find('.session-card').trigger('click');
    expect(w.emitted('click')).toEqual([['s1']]);
  });

  it('clicking the session name selects the row instead of opening rename', async () => {
    const w = mount(SessionCard, { props: makeCardProps() });
    await w.find('.session-name').trigger('click');
    expect(w.emitted('click')).toEqual([['s1']]);
  });

  it('emits close on close button click', async () => {
    const w = mount(SessionCard, { props: makeCardProps() });
    await w.find('.session-close').trigger('click');
    expect(w.emitted('close')).toEqual([['s1', 'Claude']]);
  });

  it('emits commitRename on save button click', async () => {
    const w = mount(SessionCard, { props: makeCardProps({ isEditing: true }) });
    await nextTick();
    const input = w.find('.session-rename-input');
    await input.setValue('new-name');
    await w.find('.session-rename-save').trigger('click');
    expect(w.emitted('commitRename')).toEqual([['s1', 'new-name']]);
  });

  it('emits cancelRename on cancel button click', async () => {
    const w = mount(SessionCard, { props: makeCardProps({ isEditing: true }) });
    await nextTick();
    await w.find('.session-rename-cancel').trigger('click');
    expect(w.emitted('cancelRename')).toBeTruthy();
  });

  it('emits commitRename on Enter key in input', async () => {
    const w = mount(SessionCard, { props: makeCardProps({ isEditing: true }) });
    await nextTick();
    const input = w.find('.session-rename-input');
    await input.setValue('enter-name');
    await input.trigger('keydown', { key: 'Enter' });
    expect(w.emitted('commitRename')).toEqual([['s1', 'enter-name']]);
  });

  it('emits cancelRename on Escape key in input', async () => {
    const w = mount(SessionCard, { props: makeCardProps({ isEditing: true }) });
    await nextTick();
    await w.find('.session-rename-input').trigger('keydown', { key: 'Escape' });
    expect(w.emitted('cancelRename')).toBeTruthy();
  });

  it('shows state dropdown on state button click', async () => {
    const w = mount(SessionCard, { props: makeCardProps() });
    await w.find('.session-state-btn').trigger('click');
    expect(w.find('.session-state-dropdown').exists()).toBe(true);
    const options = w.findAll('.session-state-option');
    expect(options.length).toBe(5);
  });

  it('emits stateChange when selecting from dropdown', async () => {
    const w = mount(SessionCard, { props: makeCardProps() });
    await w.find('.session-state-btn').trigger('click');
    const options = w.findAll('.session-state-option');
    await options[0].trigger('click'); // implementing
    expect(w.emitted('stateChange')).toEqual([['s1', 'implementing']]);
  });

  it('shows state labels correctly', () => {
    const implementing = mount(SessionCard, { props: makeCardProps({ sessionState: 'implementing' }) });
    expect(implementing.find('.session-state-btn').attributes('title')).toContain('Implementing');
    expect(implementing.find('.session-state-flag').attributes('title')).toContain('Implementing');

    const waiting = mount(SessionCard, { props: makeCardProps({ sessionState: 'waiting' }) });
    expect(waiting.find('.session-state-btn').attributes('title')).toContain('Waiting');
  });

  it('applies card-col-focused to correct column button', () => {
    const w = mount(SessionCard, { props: makeCardProps({ isFocused: true, focusColumn: 3 }) });
    expect(w.find('.session-close').classes()).toContain('card-col-focused');
    expect(w.find('.session-state-btn').classes()).not.toContain('card-col-focused');
  });

  it('shows the working plan on the selected row and lists it in the tooltip of the others', () => {
    const plan = { workingPlanLabel: '🗺️ Auth refactor', workingPlanTooltip: 'Auth refactor\nIn progress' };
    const selected = mount(SessionCard, { props: makeCardProps({ ...plan, isActive: true }) });
    expect(selected.find('.session-working-plan').text()).toBe('🗺️ Auth refactor');

    const other = mount(SessionCard, { props: makeCardProps(plan) });
    expect(other.find('.session-working-plan').exists()).toBe(false);
    expect(other.get('.session-card__info').attributes('title')).toContain('Auth refactor\nIn progress');
  });

  it('closes state dropdown when shared screen state is cleared', async () => {
    const w = mount(SessionCard, { props: makeCardProps() });
    await w.find('.session-state-btn').trigger('click');
    expect(w.find('.session-state-dropdown').exists()).toBe(true);
    sessionsState.stateDropdownSessionId = null;
    await nextTick();
    expect(w.find('.session-state-dropdown').exists()).toBe(false);
  });

  it('opens state dropdown when shared screen state selects the session', async () => {
    const w = mount(SessionCard, { props: makeCardProps() });
    expect(w.find('.session-state-dropdown').exists()).toBe(false);
    sessionsState.stateDropdownSessionId = 's1';
    await nextTick();
    expect(w.find('.session-state-dropdown').exists()).toBe(true);
  });

  it('renders explicit nav index hook on the row root', () => {
    const w = mount(SessionCard, { props: makeCardProps({ navIndex: 7 }) });
    expect(w.find('.session-card').attributes('data-nav-index')).toBe('7');
  });

  it('emits cancelSchedule when pending schedule cancel is clicked', async () => {
    const w = mount(SessionCard, { props: makeCardProps({ scheduledAt: 'tomorrow 10:00' }) });
    await w.find('.session-schedule-cancel').trigger('click');
    expect(w.emitted('cancelSchedule')).toEqual([['s1']]);
  });

  it('shows the in-grid state on the row root, with the grid it is in', () => {
    const w = mount(SessionCard, { props: makeCardProps({ isInGrid: true, gridNumber: 2 }) });
    expect(w.find('.session-card').classes()).toContain('in-grid');
    expect(w.get('.session-card__info').attributes('title')).toContain('Shown in Grid 2');
    expect(w.find('.session-grid-pill').text()).toContain('Grid 2');
  });

  it('shows no grid pill for a session in the main window', () => {
    const w = mount(SessionCard, { props: makeCardProps({}) });
    expect(w.find('.session-card').classes()).not.toContain('in-grid');
    expect(w.find('.session-grid-pill').exists()).toBe(false);
  });

  it('Ctrl+click and the hover-toolbar checkbox change the selection instead of switching the session', async () => {
    const w = mount(SessionCard, { props: makeCardProps({}) });
    await w.find('.session-card').trigger('click', { ctrlKey: true });
    await w.find('.session-select-box').trigger('click');
    expect(w.emitted('select')).toEqual([['s1', 'toggle'], ['s1', 'toggle']]);
    expect(w.emitted('click')).toBeUndefined();
  });

  it('select mode shows a checkbox gutter on every row instead of the toolbar checkbox', async () => {
    const w = mount(SessionCard, { props: makeCardProps({ selecting: true }) });
    expect(w.find('.session-select-box').exists()).toBe(false);
    await w.find('.session-select-gutter').trigger('click');
    expect(w.emitted('select')).toEqual([['s1', 'toggle']]);
    expect(w.find('.session-select-gutter').classes()).not.toContain('on');
  });

  it('Shift+click extends the selection only in select mode; otherwise it is a plain click', async () => {
    const idle = mount(SessionCard, { props: makeCardProps({}) });
    await idle.find('.session-card').trigger('click', { shiftKey: true });
    expect(idle.emitted('click')).toEqual([['s1']]);

    const selecting = mount(SessionCard, { props: makeCardProps({ selecting: true }) });
    await selecting.find('.session-card').trigger('click', { shiftKey: true });
    expect(selecting.emitted('select')).toEqual([['s1', 'range']]);
  });

  it('marks a ticked row with a tint class and a checked gutter, not a side stripe', () => {
    const w = mount(SessionCard, { props: makeCardProps({ selected: true, selecting: true }) });
    expect(w.find('.session-card').classes()).toEqual(expect.arrayContaining(['selected', 'selecting']));
    expect(w.find('.session-select-gutter').classes()).toContain('on');
  });

  it('a read-only (peer) row cannot be selected', async () => {
    const w = mount(SessionCard, { props: makeCardProps({ readOnly: true }) });
    expect(w.find('.session-select-box').exists()).toBe(false);
    await w.find('.session-card').trigger('click', { ctrlKey: true });
    expect(w.emitted('select')).toBeUndefined();
  });

  it('shows notifications as a 🔔N chip; the carousel opens on the chip, not inline', async () => {
    const w = mount(SessionCard, {
      props: makeCardProps({
        llmNotifications: [
          { id: 'n1', title: 'Need input', content: 'Pick a plan' },
          { id: 'n2', title: 'Done', content: 'Build green' },
        ],
      }),
    });

    expect(w.get('.session-notify-chip').text()).toBe('🔔2');
    expect(w.find('.notification-carousel').exists()).toBe(false);

    await w.get('.session-notify-chip').trigger('click');
    expect(w.find('.notification-carousel').exists()).toBe(true);
    // Opening the carousel is not selecting the row.
    expect(w.emitted('click')).toBeUndefined();

    await w.get('.session-notify-chip').trigger('click');
    expect(w.find('.notification-carousel').exists()).toBe(false);
  });

  it('closes the carousel when the last notification is gone, so the next one starts collapsed', async () => {
    const w = mount(SessionCard, {
      props: makeCardProps({ llmNotifications: [{ id: 'n1', title: 'Need input', content: 'x' }] }),
    });
    await w.get('.session-notify-chip').trigger('click');
    await w.setProps({ llmNotifications: [] });
    expect(w.find('.session-notify-chip').exists()).toBe(false);

    await w.setProps({ llmNotifications: [{ id: 'n2', title: 'Later', content: 'y' }] });
    expect(w.find('.notification-carousel').exists()).toBe(false);
  });

  it('dismisses notification only from the carousel dismiss button', async () => {
    const w = mount(SessionCard, {
      props: makeCardProps({
        llmNotifications: [{ id: 'n1', title: 'Need input', content: 'Pick a plan' }],
      }),
    });

    await w.get('.session-notify-chip').trigger('click');
    await w.find('.notification-dismiss').trigger('click');

    expect(w.emitted('dismissNotification')).toEqual([['n1']]);
    expect(w.emitted('click')).toBeUndefined();
  });

  it('copies session ref to clipboard on copy-id button click', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });

    const w = mount(SessionCard, { props: makeCardProps() });
    const btn = w.find('.session-copy-id');
    expect(btn.exists()).toBe(true);
    expect(btn.text()).toBe('🔗');

    await btn.trigger('click');
    await nextTick();

    expect(writeText).toHaveBeenCalledWith(
      'helm session: "test-session" (claude-code) id=s1',
    );

    vi.restoreAllMocks();
  });

  it('does not emit card click when copy-id button is clicked', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });

    const w = mount(SessionCard, { props: makeCardProps() });
    await w.find('.session-copy-id').trigger('click');

    expect(w.emitted('click')).toBeUndefined();

    vi.restoreAllMocks();
  });
});

// ============================================================================
// SessionGroup
// ============================================================================

import SessionGroup from '../../../renderer/components/sidebar/SessionGroup.vue';
import SessionList from '../../../renderer/components/sidebar/SessionList.vue';

function makeGroupProps(overrides: Record<string, any> = {}) {
  return {
    group: {
      dirPath: '/home/user/project',
      displayName: 'project',
      collapsed: false,
      sessionCount: 3,
    },
    navIndex: 1,
    isFocused: false,
    ...overrides,
  };
}

describe('SessionGroup', () => {
  it('accepts a session dropped on a row inside the box, not only on its title', async () => {
    const { state } = await import('../../../renderer/state.js');
    const { useSessionDrag } = await import('../../../renderer/composables/useSessionDrag.js');
    state.sessions.push({ id: 'dragged', name: 'dragged', cliType: 'claude-code', processId: 1, workingDir: '/other' } as any);
    const w = mount(SessionGroup, {
      props: makeGroupProps({ group: { dirPath: 'g1', displayName: 'G', collapsed: false, sessionCount: 1, kind: 'runtime', groupId: 'g1' } }),
      slots: { default: '<div class="member-row">member</div>' },
    });
    const drag = useSessionDrag();
    drag.beginDrag('dragged');
    try {
      await w.find('.member-row').trigger('drop');
      expect(w.emitted('addSession')).toEqual([['g1', 'dragged']]);
    } finally {
      drag.endDrag();
      state.sessions.splice(state.sessions.findIndex((s) => s.id === 'dragged'), 1);
    }
  });

  it('renders an expanded group as its name alone, a collapsed one with its count', () => {
    const expanded = mount(SessionGroup, { props: makeGroupProps() });
    expect(expanded.find('.group-name').text()).toBe('project');

    const collapsed = mount(SessionGroup, {
      props: makeGroupProps({ group: { dirPath: '/p', displayName: 'project', collapsed: true, sessionCount: 3 } }),
    });
    expect(collapsed.find('.group-name').text()).toBe('project (3)');
  });

  it('counts visible members and explains hidden ones in the tooltip', () => {
    const w = mount(SessionGroup, {
      props: makeGroupProps({ group: { dirPath: '/repo', displayName: 'Timbre', collapsed: true, sessionCount: 5, totalSessionCount: 7 } }),
    });
    expect(w.find('.group-name').text()).toBe('Timbre (5)');
    expect(w.find('.group-name').attributes('title')).toBe('5 shown, 2 hidden');
  });

  it('renders one right-aligned activity dot per member in order', () => {
    const w = mount(SessionGroup, {
      props: makeGroupProps({
        group: {
          dirPath: '/home/user/project',
          displayName: 'project',
          collapsed: true,
          sessionCount: 3,
          sessions: [
            { id: 's1', name: 'active', activityLevel: 'active' },
            { id: 's2', name: 'recent', activityLevel: 'inactive' },
            { id: 's3', name: 'idle', activityLevel: 'idle' },
          ],
        },
      }),
    });

    const dots = w.findAll('.context-ring__dot');
    expect(dots).toHaveLength(3);
    expect(dots[0].attributes('style')).toContain('rgb(68, 204, 68)');
    expect(dots[1].attributes('style')).toContain('rgb(68, 136, 255)');
    expect(dots[2].attributes('style')).toContain('rgb(85, 85, 85)');
    expect(w.findAll('.context-ring')[0].attributes('title')).toBe('active: active');
    expect(w.find('.group-activity-dots').attributes('aria-label')).toContain('recent inactive');
    expect(w.find('.group-header-trailing').exists()).toBe(true);
  });

  it('keeps activity dots visible for a collapsed group', () => {
    const w = mount(SessionGroup, {
      props: makeGroupProps({
        group: {
          dirPath: '/home/user/project',
          displayName: 'project',
          collapsed: true,
          sessionCount: 1,
          sessions: [{ id: 's1', name: 'active', activityLevel: 'active' }],
        },
      }),
    });

    expect(w.findAll('.context-ring__dot')).toHaveLength(1);
  });

  it('leaves the dots to the rows while the group is expanded', () => {
    const w = mount(SessionGroup, {
      props: makeGroupProps({
        group: {
          dirPath: '/home/user/project',
          displayName: 'project',
          collapsed: false,
          sessionCount: 1,
          sessions: [{ id: 's1', name: 'active', activityLevel: 'active' }],
        },
      }),
    });
    expect(w.find('.group-activity-dots').exists()).toBe(false);
  });

  it('does not render an activity dot cluster for an empty group', () => {
    const w = mount(SessionGroup, {
      props: makeGroupProps({
        group: {
          dirPath: '/home/user/project',
          displayName: 'project',
          collapsed: false,
          sessionCount: 0,
          sessions: [],
        },
      }),
    });

    expect(w.find('.group-activity-dots').exists()).toBe(false);
  });

  it('shows expanded chevron when not collapsed', () => {
    const w = mount(SessionGroup, { props: makeGroupProps() });
    expect(w.find('.group-chevron').text()).toBe('▾');
  });

  it('shows collapsed chevron when collapsed', () => {
    const w = mount(SessionGroup, {
      props: makeGroupProps({ group: { dirPath: '/a', displayName: 'a', collapsed: true, sessionCount: 1 } }),
    });
    expect(w.find('.group-chevron').text()).toBe('▸');
  });

  it('emits toggleCollapse on header click', async () => {
    const w = mount(SessionGroup, { props: makeGroupProps() });
    await w.find('.group-header').trigger('click');
    expect(w.emitted('toggleCollapse')).toEqual([['/home/user/project']]);
  });

  it('does not render move buttons', () => {
    const w = mount(SessionGroup, { props: makeGroupProps() });
    expect(w.find('.group-move-up').exists()).toBe(false);
    expect(w.find('.group-move-down').exists()).toBe(false);
  });

  it('applies focused class when isFocused', () => {
    const w = mount(SessionGroup, { props: makeGroupProps({ isFocused: true }) });
    expect(w.find('.group-header').classes()).toContain('focused');
  });

  it('renders explicit nav index hook on the group root', () => {
    const w = mount(SessionGroup, { props: makeGroupProps({ navIndex: 5 }) });
    expect(w.find('.group-header').attributes('data-nav-index')).toBe('5');
  });
});

// ============================================================================
// SessionList
// ============================================================================

function makeSessionListProps(overrides: Record<string, any> = {}) {
  return {
    hasSessions: true,
    groups: [
      {
        dirPath: '/workspace/a',
        collapsed: false,
        sessions: [
          { id: 's1', name: 'alpha', cliType: 'claude-code', title: 'Auth work' },
        ],
      },
      {
        dirPath: '/workspace/empty',
        collapsed: false,
        sessions: [],
      },
    ],
    directories: [
      { name: 'a', path: '/workspace/a' },
      { name: 'empty', path: '/workspace/empty' },
    ],
    navIndexMap: new Map([
      ['/workspace/a', 0],
      ['s1', 1],
    ]),
    activeFocus: 'sessions',
    focusedNavItem: { id: '/workspace/a', type: 'group-header' } as { id: string; type: string } | null,
    focusColumn: 0,
    activeSessionId: null,
    editingSessionId: null,
    sessionStates: new Map([['s1', 'idle']]),
    sessionActivityLevels: new Map([['s1', 'active']]),
    artifactCounts: new Map<string, number>(),
    workingPlanLabels: new Map([['s1', 'Plan A']]),
    workingPlanTooltips: new Map([['s1', 'Plan A tooltip']]),
    pendingSchedules: new Map([['s1', 'tomorrow']]),
    gridSessions: new Set<string>(),
    llmNotifications: new Map(),
    getCliDisplayName: vi.fn((cliType: string) => cliType === 'claude-code' ? 'Claude' : cliType),
    resolveGroupDisplayName: vi.fn((dirPath: string) => dirPath.split('/').pop() || dirPath),
    sessionShortcutMap: new Map<string, number>([['s1', 1]]),
    ...overrides,
  };
}

describe('SessionList', () => {
  it('owns the scrollable sessionsList container and New Group action', () => {
    const w = mount(SessionList, { props: makeSessionListProps() });
    expect(w.find('#sessionsList').exists()).toBe(true);
    const action = w.find('.runtime-list-actions .runtime-action');
    expect(action.exists()).toBe(true);
    expect(action.text()).toContain('New Group');
  });

  it('renders grouped sessions through SessionGroup and SessionCard', () => {
    const w = mount(SessionList, { props: makeSessionListProps() });
    expect(w.findAll('.group-header')).toHaveLength(1);
    expect(w.findAll('.session-card')).toHaveLength(1);
    expect(w.find('.group-header').attributes('data-nav-index')).toBe('0');
    expect(w.find('.session-card').attributes('data-nav-index')).toBe('1');
  });

  it('passes each member activity level to its group header dot', () => {
    const w = mount(SessionList, { props: makeSessionListProps() });
    const dot = w.find('.context-ring__dot');

    expect(dot.exists()).toBe(true);
    expect(dot.attributes('style')).toContain('rgb(68, 204, 68)');
  });

  it('uses peer-reported activity for peer row and group dots', () => {
    const w = mount(SessionList, {
      props: makeSessionListProps({
        source: 'peer',
        groups: [{
          dirPath: 'peer:p1',
          displayName: 'Peer',
          kind: 'peer',
          collapsed: false,
          sessions: [{ id: 'remote-1', name: 'Remote', cliType: 'claude-code', activityLevel: 'inactive', state: 'waiting' }],
        }],
        navIndexMap: new Map([['remote-1', 1]]),
      }),
    });
    const expected = document.createElement('span');
    expected.style.backgroundColor = getActivityColor('inactive');

    expect((w.find('.context-ring__dot').element as HTMLElement).style.backgroundColor).toBe(expected.style.backgroundColor);
    expect((w.find('.context-ring__dot').element as HTMLElement).style.backgroundColor).toBe(expected.style.backgroundColor);
    expect(w.find('.session-state-btn--readonly').attributes('title')).toContain('Waiting');
  });

  it('emits newGroup on New Group segment click', async () => {
    const w = mount(SessionList, { props: makeSessionListProps() });
    await w.find('.runtime-list-actions .runtime-action').trigger('click');
    expect(w.emitted('newGroup')).toEqual([[]]);
  });

  it('offers New factory beside New Group, so a mouse user can start a factory without the session menu', async () => {
    const w = mount(SessionList, { props: makeSessionListProps() });
    const actions = w.findAll('.runtime-list-actions .runtime-action').map(b => b.text());
    expect(actions.slice(-2)).toEqual(['＋ New Group', '＋ New factory']);
    await w.findAll('.runtime-list-actions .runtime-action').find(b => b.text().includes('New factory'))!.trigger('click');
    expect(w.emitted('newFactory')).toEqual([[]]);
  });

  it('forwards session and group events', async () => {
    const w = mount(SessionList, { props: makeSessionListProps() });
    await w.find('.group-name').trigger('click');
    expect(w.emitted('toggleGroupCollapse')).toEqual([['/workspace/a']]);

    await w.find('.session-card').trigger('click');
    expect(w.emitted('sessionClick')).toEqual([['s1']]);
  });

  it('forwards notification dismiss without treating it as a session click', async () => {
    const w = mount(SessionList, {
      props: makeSessionListProps({
        llmNotifications: new Map([
          ['s1', [{ id: 'n1', title: 'Need input', content: 'Pick a plan' }]],
        ]),
      }),
    });

    await w.get('.session-notify-chip').trigger('click');
    await w.find('.notification-dismiss').trigger('click');

    expect(w.emitted('dismissNotification')).toEqual([['n1']]);
    expect(w.emitted('sessionClick')).toBeUndefined();
  });

  it('forwards row-owned action events', async () => {
    const w = mount(SessionList, { props: makeSessionListProps() });
    await w.find('.session-schedule-cancel').trigger('click');
    expect(w.emitted('cancelSchedule')).toEqual([['s1']]);
  });

  it('shows empty state when there are no sessions', () => {
    const w = mount(SessionList, {
      props: makeSessionListProps({
        hasSessions: false,
        groups: [],
        navList: [],
      }),
    });
    expect(w.text()).toContain('No active sessions');
  });

  it('does not render cards for collapsed groups', () => {
    const w = mount(SessionList, {
      props: makeSessionListProps({
        groups: [{
          dirPath: '/workspace/a',
          collapsed: true,
          sessions: [{ id: 's1', name: 'alpha', cliType: 'claude-code', title: 'Auth work' }],
        }],
      }),
    });
    expect(w.findAll('.group-header')).toHaveLength(1);
    expect(w.findAll('.session-card')).toHaveLength(0);
  });

  it('renders long grouped lists inside the shared scroll region without dropping row actions', () => {
    const manySessions = Array.from({ length: 24 }, (_, index) => ({
      id: `s${index + 1}`,
      name: `session-${index + 1}`,
      cliType: 'claude-code',
      title: `Task ${index + 1}`,
    }));
    const navIndexMap = new Map<string, number>([['/workspace/a', 1]]);
    manySessions.forEach((session, index) => {
      navIndexMap.set(session.id, index + 2);
    });

    const w = mount(SessionList, {
      props: makeSessionListProps({
        groups: [{ dirPath: '/workspace/a', collapsed: false, sessions: manySessions }],
        navIndexMap,
        focusedNavItem: { id: 's24', type: 'session-card' },
        focusColumn: 3,
      }),
    });

    const list = w.get('#sessionsList');
    const cards = list.findAll('.session-card');
    expect(cards).toHaveLength(24);
    expect(list.findAll('.group-header')).toHaveLength(1);
    expect(cards.at(-1)?.attributes('data-nav-index')).toBe('25');
    expect(cards.at(-1)?.classes()).toContain('focused');
    expect(cards.at(-1)?.find('.session-close').classes()).toContain('card-col-focused');
    expect(cards.at(-1)?.find('.session-state-btn').exists()).toBe(true);
    expect(cards.at(-1)?.find('.session-kebab').exists()).toBe(true);
  });
});

// ============================================================================
// SpawnGrid
// ============================================================================

import SpawnGrid from '../../../renderer/components/sidebar/SpawnGrid.vue';

describe('SpawnGrid', () => {
  const items = [
    { cliType: 'claude-code', displayName: 'Claude' },
    { cliType: 'copilot-cli', displayName: 'Copilot' },
  ];

  it('renders spawn buttons for each item', () => {
    const w = mount(SpawnGrid, { props: { items, focusIndex: 0, isActive: false } });
    const buttons = w.findAll('.spawn-btn');
    expect(buttons.length).toBe(2);
    expect(buttons[0].find('.spawn-label').text()).toBe('Claude');
    expect(buttons[1].find('.spawn-label').text()).toBe('Copilot');
  });

  it('applies focused class to active item', () => {
    const w = mount(SpawnGrid, { props: { items, focusIndex: 1, isActive: true } });
    const buttons = w.findAll('.spawn-btn');
    expect(buttons[0].classes()).not.toContain('focused');
    expect(buttons[1].classes()).toContain('focused');
  });

  it('does not apply focused when not active zone', () => {
    const w = mount(SpawnGrid, { props: { items, focusIndex: 0, isActive: false } });
    expect(w.findAll('.spawn-btn')[0].classes()).not.toContain('focused');
  });

  it('emits spawn on button click', async () => {
    const w = mount(SpawnGrid, { props: { items, focusIndex: 0, isActive: false } });
    await w.findAll('.spawn-btn')[1].trigger('click');
    expect(w.emitted('spawn')).toEqual([['copilot-cli']]);
  });

  it('renders empty grid when no items', () => {
    const w = mount(SpawnGrid, { props: { items: [], focusIndex: 0, isActive: false } });
    expect(w.findAll('.spawn-btn').length).toBe(0);
  });
});

// ============================================================================
// SortBar
// ============================================================================

import SortBar from '../../../renderer/components/sidebar/SortBar.vue';

describe('SortBar', () => {
  const options = [
    { value: 'state', label: 'State' },
    { value: 'name', label: 'Name' },
    { value: 'activity', label: 'Activity' },
  ];

  it('displays current field label', () => {
    const w = mount(SortBar, { props: { options, field: 'state', direction: 'asc' } });
    expect(w.find('.sort-field-btn').text()).toContain('State');
  });

  it('displays ascending arrow', () => {
    const w = mount(SortBar, { props: { options, field: 'state', direction: 'asc' } });
    expect(w.find('.sort-direction-btn').text()).toBe('↑');
  });

  it('displays descending arrow', () => {
    const w = mount(SortBar, { props: { options, field: 'state', direction: 'desc' } });
    expect(w.find('.sort-direction-btn').text()).toBe('↓');
  });

  it('opens dropdown on field button click', async () => {
    const w = mount(SortBar, { props: { options, field: 'state', direction: 'asc' } });
    expect(w.find('.sort-dropdown').exists()).toBe(false);
    await w.find('.sort-field-btn').trigger('click');
    expect(w.find('.sort-dropdown').exists()).toBe(true);
    expect(w.findAll('.sort-dropdown-option').length).toBe(3);
  });

  it('keeps the extra actions at the end of the row, after the open dropdown', async () => {
    const w = mount(SortBar, {
      props: { options, field: 'state', direction: 'asc' },
      slots: { end: '<button class="extra" />' },
    });
    await w.find('.sort-field-btn').trigger('click');
    const order = Array.from(w.element.children, child => child.className);
    expect(order.indexOf('sort-dropdown')).toBeGreaterThan(-1);
    expect(order.at(-1)).toBe('extra');
  });

  it('marks current field as active in dropdown', async () => {
    const w = mount(SortBar, { props: { options, field: 'name', direction: 'asc' } });
    await w.find('.sort-field-btn').trigger('click');
    const opts = w.findAll('.sort-dropdown-option');
    expect(opts[0].classes()).not.toContain('active');
    expect(opts[1].classes()).toContain('active'); // name
  });

  it('emits change with new field on dropdown selection', async () => {
    const w = mount(SortBar, { props: { options, field: 'state', direction: 'asc' } });
    await w.find('.sort-field-btn').trigger('click');
    await w.findAll('.sort-dropdown-option')[2].trigger('click'); // activity
    expect(w.emitted('change')).toEqual([['activity', 'asc']]);
  });

  it('emits change with toggled direction', async () => {
    const w = mount(SortBar, { props: { options, field: 'state', direction: 'asc' } });
    await w.find('.sort-direction-btn').trigger('click');
    expect(w.emitted('change')).toEqual([['state', 'desc']]);
  });

  it('closes dropdown after selection', async () => {
    const w = mount(SortBar, { props: { options, field: 'state', direction: 'asc' } });
    await w.find('.sort-field-btn').trigger('click');
    expect(w.find('.sort-dropdown').exists()).toBe(true);
    await w.findAll('.sort-dropdown-option')[0].trigger('click');
    expect(w.find('.sort-dropdown').exists()).toBe(false);
  });

  it('toggles dropdown on repeated field button click', async () => {
    const w = mount(SortBar, { props: { options, field: 'state', direction: 'asc' } });
    await w.find('.sort-field-btn').trigger('click');
    expect(w.find('.sort-dropdown').exists()).toBe(true);
    await w.find('.sort-field-btn').trigger('click');
    expect(w.find('.sort-dropdown').exists()).toBe(false);
  });
});

// ============================================================================
// PlansGrid
// ============================================================================

import PlansGrid from '../../../renderer/components/sidebar/PlansGrid.vue';
import { getPlanStatusColor } from '../../../renderer/state-colors.js';

describe('PlansGrid', () => {
  const dirs = [
    { name: 'project-a', path: '/a', startableCount: 2, codingCount: 1, blockedCount: 0, reviewCount: 0, planningCount: 0, suggestedCount: 0 },
    { name: 'project-b', path: '/b', startableCount: 0, codingCount: 0, blockedCount: 0, reviewCount: 0, planningCount: 0, suggestedCount: 0 },
  ];

  it('renders buttons for each directory', () => {
    const w = mount(PlansGrid, { props: { directories: dirs, focusIndex: 0, isActive: false } });
    const btns = w.findAll('.plans-grid-btn');
    expect(btns.length).toBe(2);
    expect(btns[0].find('.spawn-label').text()).toBe('project-a');
    expect(btns[1].find('.spawn-label').text()).toBe('project-b');
  });

  it('shows startable dot when count > 0', () => {
    const w = mount(PlansGrid, { props: { directories: dirs, focusIndex: 0, isActive: false } });
    const dots = w.findAll('.plan-dot--ready');
    expect(dots.length).toBe(1);
    expect(dots[0].text()).toContain('2');
  });

  it('shows coding dot when count > 0', () => {
    const w = mount(PlansGrid, { props: { directories: dirs, focusIndex: 0, isActive: false } });
    const dots = w.findAll('.plan-dot--coding');
    expect(dots.length).toBe(1);
    expect(dots[0].text()).toContain('1');
  });

  it('hides dots when all counts are 0', () => {
    const w = mount(PlansGrid, {
      props: { directories: [{ name: 'x', path: '/x', startableCount: 0, codingCount: 0, blockedCount: 0, reviewCount: 0, planningCount: 0, suggestedCount: 0 }], focusIndex: 0, isActive: false },
    });
    expect(w.find('.plans-btn-dots').exists()).toBe(false);
  });

  it('shows status dots for all states', () => {
    const dir = { name: 'p', path: '/p', planningCount: 1, startableCount: 2, codingCount: 3, reviewCount: 4, blockedCount: 5, suggestedCount: 6 };
    const w = mount(PlansGrid, { props: { directories: [dir], focusIndex: 0, isActive: false } });
    expect(w.find('.plan-dot--planning').text()).toContain('1');
    expect(w.find('.plan-dot--ready').text()).toContain('2');
    expect(w.find('.plan-dot--coding').text()).toContain('3');
    expect(w.find('.plan-dot--review').text()).toContain('4');
    expect(w.find('.plan-dot--blocked').text()).toContain('5');
    const suggested = w.find('.plan-dot--suggested');
    expect(suggested.text()).toContain('6');
    const expectedColor = document.createElement('span');
    expectedColor.style.color = getPlanStatusColor('suggested');
    expect(suggested.element.style.color).toBe(expectedColor.style.color);
  });

  it('emits showPlans on button click', async () => {
    const w = mount(PlansGrid, { props: { directories: dirs, focusIndex: 0, isActive: false } });
    await w.findAll('.plans-grid-btn')[0].trigger('click');
    expect(w.emitted('showPlans')).toEqual([['/a']]);
  });

  it('applies focused class to active item', () => {
    const w = mount(PlansGrid, { props: { directories: dirs, focusIndex: 1, isActive: true } });
    const btns = w.findAll('.plans-grid-btn');
    expect(btns[0].classes()).not.toContain('focused');
    expect(btns[1].classes()).toContain('focused');
  });

  it('renders empty grid for no directories', () => {
    const w = mount(PlansGrid, { props: { directories: [], focusIndex: 0, isActive: false } });
    expect(w.findAll('.plans-grid-btn').length).toBe(0);
  });
});

// ============================================================================
// StatusStrip
// ============================================================================

import StatusStrip from '../../../renderer/components/sidebar/StatusStrip.vue';

describe('StatusStrip', () => {
  it('shows green dot when gamepad connected', () => {
    const w = mount(StatusStrip, { props: { gamepadCount: 1, totalSessions: 3, activeSessions: 1 } });
    expect(w.find('.gamepad-dot').attributes('style')).toContain('rgb(68, 204, 68)');
  });

  it('shows grey dot when no gamepad', () => {
    const w = mount(StatusStrip, { props: { gamepadCount: 0, totalSessions: 0, activeSessions: 0 } });
    expect(w.find('.gamepad-dot').attributes('style')).toContain('rgb(85, 85, 85)');
  });

  it('shows gamepad count', () => {
    const w = mount(StatusStrip, { props: { gamepadCount: 2, totalSessions: 0, activeSessions: 0 } });
    expect(w.find('.gamepad-count').text()).toContain('2');
  });

  it('shows session counts', () => {
    const w = mount(StatusStrip, { props: { gamepadCount: 0, totalSessions: 5, activeSessions: 2 } });
    expect(w.find('.status-counts').text()).toContain('5 sessions');
    expect(w.find('.status-counts').text()).toContain('2 active');
  });

  it('pluralizes sessions correctly', () => {
    const w = mount(StatusStrip, { props: { gamepadCount: 0, totalSessions: 1, activeSessions: 0 } });
    expect(w.find('.status-counts').text()).toContain('1 session');
    expect(w.find('.status-counts').text()).not.toContain('sessions');
  });
});

// ============================================================================
// BindingsTab
// ============================================================================

import BindingsTab from '../../../renderer/components/settings/pages/BindingsTab.vue';

describe('BindingsTab', () => {
  const bindings = [
    { button: 'A', action: 'keyboard', label: 'A Button', detail: '{Enter}' },
    { button: 'B', action: 'voice', label: 'B Button', detail: 'F1 tap' },
  ];
  const profiles = [{ id: 'p1', name: 'Default' }, { id: 'p2', name: 'Codex' }];

  function mountTab(props: Record<string, unknown> = {}) {
    return mount(BindingsTab, {
      props: { bindings, profiles, profileId: 'p1', addableButtons: ['X', 'Y'], sortField: 'button', sortDirection: 'asc' as const, ...props },
    });
  }

  it('renders binding cards with button and action', () => {
    const w = mountTab();
    expect(w.findAll('.binding-card').length).toBe(2);
    expect(w.find('.binding-card__button').text()).toBe('A');
    expect(w.find('.binding-action').text()).toBe('keyboard');
  });

  it('shows an empty-profile message when the profile has no bindings', () => {
    const w = mountTab({ bindings: [] });
    expect(w.find('.settings-empty').text()).toContain('No bindings in this profile');
  });

  it('with no profiles, hides binding controls and prompts to create one', () => {
    const w = mountTab({ bindings: [], profiles: [], profileId: '' });
    expect(w.find('.settings-empty').text()).toContain('No binding profiles yet');
    expect(w.find('.bindings-add-select').exists()).toBe(false);
    expect(w.find('.bindings-profile-delete').exists()).toBe(false);
  });

  it('emits selectProfile from the profile picker', async () => {
    const w = mountTab();
    await w.find('.bindings-profile-select').setValue('p2');
    expect(w.emitted('selectProfile')).toEqual([['p2']]);
  });

  it('emits createProfile (blank vs duplicate) and renameProfile', async () => {
    const w = mountTab();
    await w.find('.bindings-profile-new').trigger('click');
    await w.find('.bindings-profile-duplicate').trigger('click');
    await w.find('.bindings-profile-rename').trigger('click');
    expect(w.emitted('createProfile')).toEqual([[false], [true]]);
    expect(w.emitted('renameProfile')).toHaveLength(1);
  });

  it('deleteProfile needs a confirming second click', async () => {
    const w = mountTab();
    const del = w.find('.bindings-profile-delete');
    await del.trigger('click');
    expect(w.emitted('deleteProfile')).toBeUndefined();
    await del.trigger('click');
    expect(w.emitted('deleteProfile')).toHaveLength(1);
  });

  it('emits editBinding on card click', async () => {
    const w = mountTab();
    await w.findAll('.binding-card')[0].trigger('click');
    expect(w.emitted('editBinding')).toEqual([['A']]);
  });

  it('emits deleteBinding on delete button double-click (confirm pattern)', async () => {
    const w = mountTab();
    const deleteBtn = w.findAll('.binding-card')[0].find('.binding-card__delete');
    await deleteBtn.trigger('click');
    await deleteBtn.trigger('click');
    expect(w.emitted('deleteBinding')).toEqual([['A']]);
  });

  it('emits addBinding from the add selector', async () => {
    const w = mountTab();
    await w.find('.bindings-add-select').setValue('Y');
    expect(w.emitted('addBinding')).toEqual([['Y']]);
  });

  it('emits sortChange when sort controls change', async () => {
    const w = mountTab();
    await w.find('.bindings-sort-select').setValue('action');
    await w.find('.bindings-sort-direction').trigger('click');
    expect(w.emitted('sortChange')).toEqual([
      ['action', 'asc'],
      ['button', 'desc'],
    ]);
  });
});

// ============================================================================
// ChipbarActionsTab
// ============================================================================

import ChipbarActionsTab from '../../../renderer/components/settings/pages/ChipbarActionsTab.vue';

describe('ChipbarActionsTab', () => {
  const actions = [
    { label: 'Plan', sequence: 'plan{Enter}' },
    { label: 'Build', sequence: 'npm run build{Enter}' },
  ];

  it('renders chipbar actions and template help', () => {
    const w = mount(ChipbarActionsTab, { props: { actions } });
    expect(w.findAll('.settings-list-item').length).toBe(2);
    expect(w.text()).toContain('Template expansions');
    expect(w.text()).toContain('Plan');
  });

  it('shows an empty state when no actions are configured', () => {
    const w = mount(ChipbarActionsTab, { props: { actions: [] } });
    expect(w.find('.settings-empty').text()).toContain('No chip bar actions configured');
  });

  it('emits add and edit actions', async () => {
    const w = mount(ChipbarActionsTab, { props: { actions } });
    await w.find('.settings-panel__header button').trigger('click');
    await w.findAll('.settings-list-item')[1].findAll('button')[2].trigger('click');
    expect(w.emitted('add')).toBeTruthy();
    expect(w.emitted('edit')).toEqual([[1]]);
  });

  it('emits move with source and target indices', async () => {
    const w = mount(ChipbarActionsTab, { props: { actions } });
    const items = w.findAll('.settings-list-item');
    expect(items[0].findAll('button')[0].attributes('disabled')).toBeDefined();
    await items[0].findAll('button')[1].trigger('click');
    await items[1].findAll('button')[0].trigger('click');
    expect(w.emitted('move')).toEqual([
      [0, 1],
      [1, 0],
    ]);
  });

  it('confirms before emitting delete', async () => {
    const w = mount(ChipbarActionsTab, { props: { actions } });
    const deleteButton = w.findAll('.settings-list-item')[0].findAll('button')[3];
    await deleteButton.trigger('click');
    expect(w.emitted('delete')).toBeUndefined();
    expect(deleteButton.text()).toBe('Confirm?');
    await deleteButton.trigger('click');
    expect(w.emitted('delete')).toEqual([[0]]);
  });

  it('resets delete confirm after reorder', async () => {
    const w = mount(ChipbarActionsTab, { props: { actions } });
    const deleteButton = w.findAll('.settings-list-item')[0].findAll('button')[3];
    await deleteButton.trigger('click');
    expect(deleteButton.text()).toBe('Confirm?');

    const downButton = w.findAll('.settings-list-item')[0].findAll('button')[1];
    await downButton.trigger('click');
    expect(w.emitted('move')).toEqual([[0, 1]]);

    // Parent handles move by updating the actions prop with reordered array
    const reordered = [actions[1], actions[0]];
    await w.setProps({ actions: reordered });
    await nextTick();

    const newFirstItemButtons = w.findAll('.settings-list-item')[0].findAll('button');
    expect(newFirstItemButtons[3].text()).toBe('Delete');
    expect(w.emitted('delete')).toBeUndefined();
  });

  it('resets delete confirm when actions prop changes externally', async () => {
    const w = mount(ChipbarActionsTab, { props: { actions } });
    const deleteButton = w.findAll('.settings-list-item')[0].findAll('button')[3];
    await deleteButton.trigger('click');
    expect(deleteButton.text()).toBe('Confirm?');

    await w.setProps({
      actions: [
        { label: 'New', sequence: 'new{Enter}' },
        { label: 'Plan', sequence: 'plan{Enter}' },
        { label: 'Build', sequence: 'npm run build{Enter}' },
      ],
    });
    await nextTick();

    const firstButton = w.findAll('.settings-list-item')[0].findAll('button')[3];
    expect(firstButton.text()).toBe('Delete');
    expect(w.emitted('delete')).toBeUndefined();
  });
});

// ============================================================================
// VoiceTab
// ============================================================================

import VoiceTab from '../../../renderer/components/settings/pages/VoiceTab.vue';

describe('VoiceTab', () => {
  const config = { openWhisprPath: 'C:\ow', openWhisprModelPath: 'model.bin', piperPath: 'piper.exe', piperVoicePath: 'v.onnx', ffmpegPath: 'ffmpeg.exe' };

  it('owns every speech tool path, prefilled from config', () => {
    const w = mount(VoiceTab, { props: { config } });
    for (const [key, value] of Object.entries(config)) {
      expect((w.find(`[data-field="${key}"] input`).element as HTMLInputElement).value).toBe(value);
    }
  });

  it('saves a field immediately on blur', async () => {
    const w = mount(VoiceTab, { props: { config } });
    const input = w.find('[data-field="piperPath"] input');
    await input.setValue('D:\piper.exe');
    await input.trigger('blur');
    expect(w.emitted('updateField')).toContainEqual(['piperPath', 'D:\piper.exe']);
  });
});

describe('ContextRing', () => {
  const usage = (tokens: number) => ({ tokens, window: 200_000 });

  it('draws the arc at the share of the circle and colours it by level', async () => {
    const { default: ContextRing } = await import('../../../renderer/components/sidebar/ContextRing.vue');
    const mk = (tokens: number) => mount(ContextRing, { props: { activityLevel: 'active', contextUsage: usage(tokens) } });
    const ok = mk(100_000);
    expect(ok.find('.context-ring__arc').exists()).toBe(true);
    expect(ok.find('.context-ring__fill').attributes('style')).toContain('stroke-dasharray: 50 100');
    expect(ok.find('.context-ring__inner').classes()).toContain('level-ok');
    expect(mk(170_000).find('.context-ring__inner').classes()).toContain('level-warn');
    expect(mk(190_000).find('.context-ring__inner').classes()).toContain('level-hot');
  });

  it('heartbeats only past the circle', async () => {
    const { default: ContextRing } = await import('../../../renderer/components/sidebar/ContextRing.vue');
    const mk = (tokens: number) => mount(ContextRing, { props: { activityLevel: 'active', contextUsage: usage(tokens) } });
    expect(mk(200_000).find('.context-ring__inner').classes()).not.toContain('overflow');
    expect(mk(230_000).find('.context-ring__inner').classes()).toContain('overflow');
  });

  it('is the plain dot without a reading', async () => {
    const { default: ContextRing } = await import('../../../renderer/components/sidebar/ContextRing.vue');
    const w = mount(ContextRing, { props: { activityLevel: 'idle' } });
    expect(w.find('.context-ring__arc').exists()).toBe(false);
    expect(w.find('.context-ring__dot').exists()).toBe(true);
  });

  it('shows the graph card on hover when history exists', async () => {
    const { default: ContextRing } = await import('../../../renderer/components/sidebar/ContextRing.vue');
    const w = mount(ContextRing, {
      attachTo: document.body,
      props: {
        activityLevel: 'active',
        contextUsage: usage(100_000),
        // The card charts the last 5 hours, so the sample must be recent.
        contextHistory: [{ at: Date.now() - 60_000, tokens: 100_000 }],
      },
    });
    await w.trigger('mouseenter');
    expect(document.body.querySelector('.context-card')).not.toBeNull();
    expect(document.body.querySelector('.context-card .usage-chart__line--context')).not.toBeNull();
    await w.trigger('mouseleave');
    expect(document.body.querySelector('.context-card')).toBeNull();
    w.unmount();
  });
});
