/**
 * NotificationCarousel tests — carousel navigation, dismiss, and edge cases.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import NotificationCarousel from '../../../renderer/components/sidebar/NotificationCarousel.vue';

const NOTIFICATIONS = [
  { id: 'n1', title: 'First', content: 'Content one' },
  { id: 'n2', title: 'Second', content: 'Content two' },
  { id: 'n3', title: 'Third', content: 'Content three' },
];

describe('NotificationCarousel', () => {
  it('after dismiss, currentIndex stays in bounds', async () => {
    const w = mount(NotificationCarousel, {
      props: { notifications: NOTIFICATIONS, sessionId: 's1' },
    });

    // Advance to last (index 2)
    const arrows = w.findAll('.nav-arrow');
    await arrows[1].trigger('click');
    await arrows[1].trigger('click');
    expect(w.find('.carousel-title').text()).toBe('Third');

    // Dismiss the last item — emit fires but parent must remove the item
    await w.find('.notification-dismiss').trigger('click');
    expect(w.emitted('dismiss')).toEqual([['n3']]);

    // Simulate parent removing the notification (array shrinks from 3 to 2)
    await w.setProps({ notifications: NOTIFICATIONS.slice(0, 2) });
    await nextTick();

    // Index should have been clamped to 1, showing "Second"
    expect(w.find('.carousel-title').text()).toBe('Second');
  });
});

describe('NotificationCarousel — user notes', () => {
  const llm = { id: 'n1', title: 'Build done', content: 'green' };
  const note = { id: 'u1', title: 'Note', content: 'check copilot', kind: 'note' as const };

  it('jumps to a note added while another notification is showing', async () => {
    const w = mount(NotificationCarousel, { props: { notifications: [llm, { id: 'n0', title: 'Older', content: 'x' }], sessionId: 's1' } });
    await w.findAll('.nav-arrow')[1].trigger('click');
    expect(w.find('.carousel-title').text()).toBe('Older');
    await w.setProps({ notifications: [note, llm, { id: 'n0', title: 'Older', content: 'x' }] });
    expect(w.find('.carousel-text').text()).toBe('check copilot');
  });
});
