/**
 * Sidebar component tests — Phase 4 Vue SFC sidebar components.
 *
 * Tests all 11 sidebar components using @vue/test-utils mount().
 * Each component is tested for rendering, props reactivity, events, and interactions.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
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

  it('Ctrl+click and the hover-toolbar checkbox change the selection instead of switching the session', async () => {
    const w = mount(SessionCard, { props: makeCardProps({}) });
    await w.find('.session-card').trigger('click', { ctrlKey: true });
    await w.find('.session-select-box').trigger('click');
    expect(w.emitted('select')).toEqual([['s1', 'toggle'], ['s1', 'toggle']]);
    expect(w.emitted('click')).toBeUndefined();
  });

  it('Shift+click extends the selection only in select mode; otherwise it is a plain click', async () => {
    const idle = mount(SessionCard, { props: makeCardProps({}) });
    await idle.find('.session-card').trigger('click', { shiftKey: true });
    expect(idle.emitted('click')).toEqual([['s1']]);

    const selecting = mount(SessionCard, { props: makeCardProps({ selecting: true }) });
    await selecting.find('.session-card').trigger('click', { shiftKey: true });
    expect(selecting.emitted('select')).toEqual([['s1', 'range']]);
  });

  it('a read-only (peer) row cannot be selected', async () => {
    const w = mount(SessionCard, { props: makeCardProps({ readOnly: true }) });
    expect(w.find('.session-select-box').exists()).toBe(false);
    await w.find('.session-card').trigger('click', { ctrlKey: true });
    expect(w.emitted('select')).toBeUndefined();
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
});

// ============================================================================
// SpawnGrid
// ============================================================================

// ============================================================================
// SortBar
// ============================================================================

// ============================================================================
// PlansGrid
// ============================================================================

// ============================================================================
// StatusStrip
// ============================================================================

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

  it('deleteProfile needs a confirming second click', async () => {
    const w = mountTab();
    const del = w.find('.bindings-profile-delete');
    await del.trigger('click');
    expect(w.emitted('deleteProfile')).toBeUndefined();
    await del.trigger('click');
    expect(w.emitted('deleteProfile')).toHaveLength(1);
  });

  it('emits deleteBinding on delete button double-click (confirm pattern)', async () => {
    const w = mountTab();
    const deleteBtn = w.findAll('.binding-card')[0].find('.binding-card__delete');
    await deleteBtn.trigger('click');
    await deleteBtn.trigger('click');
    expect(w.emitted('deleteBinding')).toEqual([['A']]);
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

  it('saves a field immediately on blur', async () => {
    const w = mount(VoiceTab, { props: { config } });
    const input = w.find('[data-field="piperPath"] input');
    await input.setValue('D:\piper.exe');
    await input.trigger('blur');
    expect(w.emitted('updateField')).toContainEqual(['piperPath', 'D:\piper.exe']);
  });
});

