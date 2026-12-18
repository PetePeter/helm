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
      loopContinues: 0,
      pendingSubagents: 0,
      artifactCount: 0,
      workingPlanLabel: '',
      workingPlanTooltip: '',
      ...props,
    } as never,
  });
}

const BUSY = {
  unreadChatCount: 3,
  artifactCount: 2,
  pendingSubagents: 1,
  llmNotifications: [{ id: 'n1', title: 'Need input', content: 'Pick a plan' }],
};

const line1Chips = (w: ReturnType<typeof mountCard>) =>
  w.findAll('.session-name-line .session-chips > *, .session-name-line .session-chip-more');

it('suppresses the inherited row title only on the graph trigger', async () => {
  const w = mountCard(BUSY, { contextUsage: { tokens: 1000, window: 200000 } });
  expect(w.get('.session-card__info').attributes('title')).toBeTruthy();
  const ring = w.get('.context-ring');
  expect(ring.attributes('title')).toBe('');
  await ring.trigger('mouseenter');
  expect(document.querySelector('.context-card')).toBeTruthy();
  w.unmount();
});

describe('SessionCard chip budget', () => {
  it('shows at most two chips on line 1 however busy the row is', () => {
    const w = mountCard(BUSY);
    expect(line1Chips(w)).toHaveLength(2);
    expect(w.find('.session-notify-chip').exists()).toBe(true);
    expect(w.get('.session-chip-more').text()).toBe('+3');
  });

  it('lists the folded chips in the +N tooltip and the row tooltip', () => {
    const w = mountCard(BUSY);
    const folded = w.get('.session-chip-more').attributes('title')!;
    expect(folded).toContain('3 new Chat messages');
    expect(folded).toContain('1 subagent working');
    expect(folded).toContain('2 artifacts');
    expect(w.get('.session-card__info').attributes('title')).toContain('2 artifacts');
  });

  it('puts the folded chips at the end of the selected row\'s line 2 (no third line), still clickable', async () => {
    expect(mountCard(BUSY).find('.session-extras').exists()).toBe(false);

    const w = mountCard({ ...BUSY, isActive: true });
    const extras = w.get('.session-meta-line .session-extras');
    expect(extras.find('.session-chat-unread').exists()).toBe(true);
    expect(extras.find('.session-loop-indicator').exists()).toBe(true);
    await extras.get('.session-artifact-entry').trigger('click');
    expect(w.emitted('showArtifacts')).toEqual([['s1']]);
    expect(w.emitted('click')).toBeUndefined();
  });

  it('keeps a lone chip on line 1 with no +N', () => {
    const w = mountCard({ unreadChatCount: 2 });
    expect(line1Chips(w)).toHaveLength(1);
    expect(w.find('.session-chip-more').exists()).toBe(false);
    expect(w.find('.session-extras').exists()).toBe(false);
  });

  it('keeps the scheduled-resume cancel reachable as a chip', async () => {
    const w = mountCard({ scheduledAt: 'tomorrow 10:00' });
    await w.get('.session-schedule-cancel').trigger('click');
    expect(w.emitted('cancelSchedule')).toEqual([['s1']]);
  });
});

describe('SessionCard line 2', () => {
  it('is always there, so an untitled row is as tall as a titled one (E8)', () => {
    const w = mountCard({});
    expect(w.get('.session-meta-line .session-meta').text()).toBe('');
  });


  it('is one clipped line, never a scrolling ticker', () => {
    const w = mountCard({}, { mission: { text: 'Ship the declutter', setBy: 'ai', setAt: 1 } });
    expect(w.get('.session-meta').text()).toBe('Ship the declutter');
    expect(w.find('.ticker-text').exists()).toBe(false);
  });

  it('flags a non-idle state without spending a chip', () => {
    const idle = mountCard();
    expect(idle.find('.session-state-flag').exists()).toBe(false);

    const busy = mountCard({ sessionState: 'implementing' });
    expect(busy.get('.session-state-flag').text()).toBe('🔨');
    expect(busy.get('.session-state-flag').attributes('title')).toContain('Implementing');
  });
});

describe('SessionCard info that hides when the row is squeezed', () => {
  it('keeps the ETA and the jump shortcut reachable in the row tooltip', () => {
    const w = mountCard({ shortcutKey: 4 }, { eta: { at: new Date(2026, 9, 18, 14, 30).getTime(), setAt: 1, note: 'review build' } });
    const tooltip = w.get('.session-card__info').attributes('title')!;
    expect(tooltip).toContain('ETA 14:30');
    expect(tooltip).toContain('review build');
    expect(tooltip).toContain('^4');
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
