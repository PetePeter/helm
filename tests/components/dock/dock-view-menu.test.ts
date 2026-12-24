/** @vitest-environment jsdom */

import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import DockViewMenu from '../../../renderer/components/dock/DockViewMenu.vue';

const items = [
  { id: 'terminal', title: 'Terminal', icon: '▶', closed: false },
  { id: 'artifacts', title: 'Artifacts', icon: '📄', closed: true },
] as const;

describe('DockViewMenu', () => {
  it('separates closed panes from open ones so recovery is findable', async () => {
    const wrapper = mount(DockViewMenu, { props: { open: true, items } });
    const buttons = wrapper.findAll('[role="menuitemcheckbox"]');

    expect(buttons.map(button => button.get('.dock-view-menu__label').text())).toEqual(['Terminal', 'Artifacts']);
    expect(buttons[0].attributes('aria-checked')).toBe('true');
    expect(buttons[1].attributes('aria-checked')).toBe('false');
    expect(buttons[1].classes()).toContain('dock-view-menu__item--closed');
    expect(wrapper.findAll('.dock-view-menu__heading').map(h => h.text())).toEqual(['Open panes', 'Closed panes']);

    await buttons[1].trigger('click');
    await wrapper.get('.dock-view-menu__reset').trigger('click');
    expect(wrapper.emitted('toggle')).toEqual([['artifacts']]);
    expect(wrapper.emitted('reset')).toEqual([[]]);
  });
});
