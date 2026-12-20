// @vitest-environment jsdom
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { WalkthroughStep } from '../src/types/walkthrough.js';
import Sidebar from '../renderer/components/dock/walkthrough/SidebarLayout.vue';
import Slide from '../renderer/components/dock/walkthrough/SlideLayout.vue';

const steps: WalkthroughStep[] = ['Login', 'Patients', 'Edit', 'Large list', 'Empty list'].map((label, i) => ({
  id: String(i), index: i + 1, label, path: 'Open app', intent: 'Check rows', note: 'Observed',
  outcome: (['pass', 'fail', 'pending', 'evidence', 'pass'] as const)[i],
  parentStepId: i >= 3 ? '1' : undefined,
}));
const options = { props: { steps, step: steps[3] }, slots: { default: 'Screenshot' } };

describe('walkthrough layouts', () => {
  it('groups late subcases under their parent and jumps by stable id', async () => {
    const view = mount(Sidebar, options);
    const rows = view.findAll('nav > div');
    expect(rows.map(row => row.get('span').text())).toEqual([
      '1 · Login', '2 · Patients', '2a · Large list', '2b · Empty list', '3 · Edit',
    ]);
    expect(rows[2].attributes('aria-current')).toBe('step');
    expect(rows[2].classes()).toContain('subcase');
    expect(rows[1].text()).toContain('fail');
    await rows[4].get('button').trigger('click');
    expect(view.emitted('jump')).toEqual([['2']]);
    expect(view.text()).toContain('Screenshot');
    expect(view.get('footer .badge + small').text()).toBe('Observed');
  });

  it('shows the selected check and updates progress with each published outcome', async () => {
    const view = mount(Slide, options);
    for (const value of ['Screenshot', 'Large list', 'Open app', 'Check rows']) {
      expect(view.text()).toContain(value);
    }
    expect(view.get('footer').text()).not.toMatch(/Verdict|Path/);
    expect(view.get('footer .badge + small').text()).toBe('Observed');
    await view.setProps({ step: { ...steps[3], note: '', description: '**Review**\nNext<script>alert(1)</script><img src=x onerror=alert(1)>' } });
    const panel = view.get('footer');
    expect(panel.find('small').exists()).toBe(false);
    expect(panel.get('strong').text()).toBe('Review');
    expect(panel.find('br').exists()).toBe(true);
    expect(panel.find('script,img').exists()).toBe(false);
    expect(panel.text()).not.toContain('Open app');
    expect(view.findAll('li').map(item => item.attributes('data-outcome'))).toEqual(steps.map(s => s.outcome));
    expect(view.get('li[aria-current="step"]').attributes('data-outcome')).toBe('evidence');
    await view.setProps({ step: steps[0] });
    expect(view.get('li[aria-current="step"]').attributes('data-outcome')).toBe('pass');
  });
});
