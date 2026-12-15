/**
 * Row declutter, through the real SessionCard: line 1 holds at most two chips,
 * everything folded away stays reachable, and the mission is one clipped line.
 * @vitest-environment jsdom
 */
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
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
      elapsedText: '0:00:00:00',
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

  it('puts the folded chips on the selected row, still clickable', async () => {
    expect(mountCard(BUSY).find('.session-extras').exists()).toBe(false);

    const w = mountCard({ ...BUSY, isActive: true });
    const extras = w.get('.session-extras');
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
