// @vitest-environment jsdom
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { expect, it, vi } from 'vitest';
import WalkthroughPane from '../renderer/components/dock/WalkthroughPane.vue';
import { useWalkthroughStore } from '../renderer/stores/walkthrough.js';
import type { Walkthrough } from '../src/types/walkthrough.js';

vi.mock('../renderer/stores/app.js', () => ({ useAppStore: () => ({ state: { activeSessionId: 's' } }) }));
vi.mock('../renderer/ipc/clients.js', () => ({
  walkthroughClient: {
    walkthroughList: async () => [],
    onWalkthroughChanged: () => () => {},
    walkthroughFrame: async () => 'data:image/png;base64,AAAA',
  },
}));

it('follows published frames, captions and outcome changes without replacing the input', async () => {
  const pinia = createPinia();
  const pane = mount(WalkthroughPane, { global: { plugins: [pinia] } });
  await flushPromises();
  const store = useWalkthroughStore(pinia);
  const record: Walkthrough = {
    sessionId: 's', id: 'w', title: 'Patient list', status: 'running', layout: 'frame',
    source: 'live', createdAt: 1, targetDir: '', steps: [{
      id: 'one', index: 1, label: 'Paging', path: 'Login → Patients', intent: 'Check rows',
      outcome: 'pass', note: 'Five rows', frameAttachmentId: 'frame',
    }],
  };
  store.bySession.set('s', record);
  await flushPromises();
  for (const field of ['Patient list', 'Step 1 / 1', 'Paging', 'Login → Patients', 'Check rows', 'Five rows']) {
    expect(pane.text()).toContain(field);
  }
  expect(pane.get('img').attributes('src')).toBe('data:image/png;base64,AAAA');
  expect(pane.get('.pass').text()).toBe('pass');
  await pane.get('input[placeholder="Type or dictate…"]').setValue('draft');
  store.bySession.set('s', { ...record, steps: [...record.steps, {
    ...record.steps[0], index: 2, id: 'two', outcome: 'fail', frameAttachmentId: undefined,
  }] });
  await flushPromises();
  expect(pane.text()).toContain('Step 2 / 2');
  expect(pane.get('.fail').text()).toBe('fail');
  expect(pane.find('img').exists()).toBe(false);
  expect(pane.get('input').element.value).toBe('draft');
  pane.unmount();
});
