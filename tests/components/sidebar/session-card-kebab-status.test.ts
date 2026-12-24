/**
 * Session row menu and status icons, using the real SessionCard.
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import SessionCard from '../../../renderer/components/sidebar/SessionCard.vue';
import { contextMenu } from '../../../renderer/stores/modal-bridge.js';
import { sessionsState } from '../../../renderer/stores/sessions-screen.js';

function mountCard(session: Record<string, unknown> = {}, isFocused = false, focusColumn = 0) {
  return mount(SessionCard, {
    props: {
      session: { id: 's1', name: 'worker', cliType: 'claude-code', ...session },
      navIndex: 0,
      displayName: 'worker',
      isFocused,
      focusColumn,
      isActive: false,
      isEditing: false,
      sessionState: 'idle',
      activityLevel: 'idle',
      unreadChatCount: 0,
      pendingSubagents: 0,
      artifactCount: 0,
      workingPlanLabel: '',
      workingPlanTooltip: '',
      isInGrid: false,
      llmNotifications: [],
      shortcutKey: null,
    } as never,
  });
}

beforeEach(() => {
  contextMenu.visible = false;
  sessionsState.stateDropdownSessionId = null;
  sessionsState.stateDropdownFocusIndex = 0;
  sessionsState.editingSessionId = null;
  sessionsState.renameDraft = '';
  sessionsState.renameSelectionStart = 0;
  sessionsState.renameSelectionEnd = 0;
});

describe('SessionCard menu and status icons', () => {
  it.each([
    ['read-only', { readOnly: true }],
    ['renaming', { isEditing: true }],
  ])('does not open the row menu when %s', async (_state, props) => {
    const w = mountCard();
    await w.setProps(props);
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });

    w.find('.session-card').element.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(contextMenu.visible).toBe(false);
  });

  it('a locked session still cannot be closed', () => {
    expect(mountCard({ locked: true }).find('.session-close').attributes('disabled')).toBeDefined();
  });

  it('binds rename draft and caret selection to the screen state', async () => {
    const w = mountCard({ name: 'worker' });
    await w.setProps({ isEditing: true });
    await nextTick();

    const input = w.get('.session-rename-input');
    expect((input.element as HTMLInputElement).value).toBe('worker');
    expect((input.element as HTMLInputElement).selectionStart).toBe(0);
    expect((input.element as HTMLInputElement).selectionEnd).toBe('worker'.length);

    await input.setValue('renamed');
    expect(sessionsState.renameDraft).toBe('renamed');

    sessionsState.renameSelectionStart = 3;
    sessionsState.renameSelectionEnd = 3;
    await nextTick();
    expect((input.element as HTMLInputElement).selectionStart).toBe(3);
    expect((input.element as HTMLInputElement).selectionEnd).toBe(3);
  });
});

