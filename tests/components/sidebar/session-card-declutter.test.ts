/**
 * Row declutter, through the real SessionCard: line 1 holds at most two chips,
 * everything folded away stays reachable, and the mission is one clipped line.
 * @vitest-environment jsdom
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { sessionsState } from '../../../renderer/stores/sessions-screen.js';
import SessionCard from '../../../renderer/components/sidebar/SessionCard.vue';

function mountCard(props: Record<string, unknown> = {}, session: Record<string, unknown> = {}) {
  return mount(SessionCard, {
    props: {
      session: { id: 's1', name: 'worker', cliType: 'claude-code', ...session },
      navIndex: 0,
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
      ...props,
    } as never,
  });
}

describe('SessionCard chip budget', () => {
  it('keeps the scheduled-resume cancel reachable as a chip', async () => {
    const w = mountCard({ scheduledAt: 'tomorrow 10:00' });
    await w.get('.session-schedule-cancel').trigger('click');
    expect(w.emitted('cancelSchedule')).toEqual([['s1']]);
  });
});

describe('SessionCard hover actions', () => {
  it('stays open for keyboard focus, but not after a mouse click leaves focus on a button', async () => {
    const w = mountCard();
    const strip = w.get('.session-actions');
    const button = w.get('.session-copy-id');

    // A click focuses the button but is not :focus-visible.
    vi.spyOn(button.element, 'matches').mockReturnValue(false);
    await button.trigger('focusin');
    expect(strip.classes()).not.toContain('session-actions--pinned');

    // Tabbing to it is.
    vi.spyOn(button.element, 'matches').mockReturnValue(true);
    await button.trigger('focusin');
    expect(strip.classes()).toContain('session-actions--pinned');

    await button.trigger('focusout');
    expect(strip.classes()).not.toContain('session-actions--pinned');
  });
});

describe('SessionCard state dropdown placement', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sessionsState.stateDropdownSessionId = null;
  });

  it('is placed from the state button, flipped above on a last row with no room below', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      { top: 740, bottom: 760, right: 900, left: 800, width: 100, height: 20, x: 800, y: 740, toJSON: () => ({}) } as DOMRect,
    );
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(150);
    const w = mountCard();

    sessionsState.stateDropdownSessionId = 's1';
    await nextTick();
    await flushPromises();

    const style = w.get('.session-state-dropdown').attributes('style')!;
    expect(style).toContain(`top: ${740 - 150 - 2}px`);
    expect(style).toContain(`right: ${window.innerWidth - 900}px`);
  });
});
