// @vitest-environment jsdom

/**
 * SessionCard peer-origin styling — a session created on this machine by a
 * remote Helm peer renders with the `peer-created` class (light blue card).
 */

import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import SessionCard from '../renderer/components/sidebar/SessionCard.vue';
import { getActivityColor } from '../renderer/state-colors.js';

function baseProps(session: Record<string, unknown>) {
  return {
    session: { id: 's1', name: 'Session', cliType: 'claude-code', ...session },
    navIndex: 0,
    sessionState: 'idle',
    activityLevel: 'idle',
    displayName: 'Session',
    artifactCount: 0,
    workingPlanLabel: '',
    workingPlanTooltip: '',
    pendingSubagents: 0,
    isActive: false,
    isFocused: false,
    focusColumn: 0 as const,
    isEditing: false,
  };
}

describe('SessionCard peer origin', () => {

  it('uses the peer activity state colour and offers attach without local controls', () => {
    const wrapper = mount(SessionCard, { props: { ...baseProps({}), activityLevel: 'active', readOnly: true, stateReadOnly: true } });
    const expectedColor = document.createElement('span');
    expectedColor.style.backgroundColor = getActivityColor('active');
    expect((wrapper.find('.context-ring__dot').element as HTMLElement).style.backgroundColor)
      .toBe(expectedColor.style.backgroundColor);
    expect(wrapper.find('.session-attach-btn').exists()).toBe(true);
    expect(wrapper.find('.session-state-dropdown').exists()).toBe(false);
    expect(wrapper.find('.session-kebab').exists()).toBe(false);
    expect(wrapper.find('.session-close').exists()).toBe(false);
  });
});
