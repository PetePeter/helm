// @vitest-environment jsdom
import { installKeyRouter } from '../renderer/keyboard/router.js';
import { mount, flushPromises } from '@vue/test-utils';
import { reactive } from 'vue';
import { createPinia } from 'pinia';
import { expect, it, vi } from 'vitest';
import StepContent from '../renderer/components/dock/walkthrough/StepContent.vue';
import WalkthroughPane from '../renderer/components/dock/WalkthroughPane.vue';
import { artifactsClient, walkthroughClient } from '../renderer/ipc/clients.js';
import { useWalkthroughStore } from '../renderer/stores/walkthrough.js';
import type { Walkthrough } from '../src/types/walkthrough.js';

const state = reactive({ activeSessionId: 's' });
const records = new Map<string, Walkthrough>();
vi.mock('../renderer/stores/app.js', () => ({ useAppStore: () => ({ state }) }));
vi.mock('../renderer/ipc/clients.js', () => ({
  artifactsClient: { artifactPrepareRender: vi.fn(async () => 'token') },
  walkthroughClient: {
    walkthroughSetViewedStep: vi.fn(async (session: string, id: string, target: string | null) => {
      const store = useWalkthroughStore();
      const record = store.displayed(session)!;
      store.bySession.set(session, { ...record, userViewedStepId: target ?? record.steps.at(-1)?.id });
    }),
    walkthroughInterject: vi.fn(),
    walkthroughSetLayout: vi.fn(),
    walkthroughList: async (id: string) => records.has(id) ? [records.get(id)!] : [],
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
  await pane.get('input').trigger('keydown', { key: 'Enter' });
  await flushPromises();
  expect(walkthroughClient.walkthroughInterject).toHaveBeenCalledWith('s', 'w', 'two', 'comment', 'draft');
  expect(pane.get('input').element.value).toBe('');
  expect(pane.get('input').element.maxLength).toBe(4000);
  let finish!: () => void;
  vi.mocked(walkthroughClient.walkthroughInterject).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  await pane.get('input').setValue('still verifying');
  await pane.get('input').trigger('keydown', { key: 'Enter' });
  expect(pane.get('[aria-label="Pause"]').attributes('disabled')).toBeUndefined();
  await pane.get('[aria-label="Pause"]').trigger('click');
  finish();
  expect(walkthroughClient.walkthroughInterject).toHaveBeenCalledWith('s', 'w', 'two', 'pause', '');
  await flushPromises();
  vi.mocked(walkthroughClient.walkthroughInterject).mockRejectedValueOnce(new Error('offline'));
  await pane.get('input').setValue('keep this');
  await pane.get('input').trigger('keydown', { key: 'Enter' });
  await flushPromises();
  expect(pane.get('[role="alert"]').text()).toContain('Delivery failed');
  expect(pane.get('input').element.value).toBe('keep this');
  pane.unmount();
});

it('saves the layout for the active walkthrough and keeps a sidebar jump local', async () => {
  const pinia = createPinia();
  const pane = mount(WalkthroughPane, { global: { plugins: [pinia] } });
  await flushPromises();
  const store = useWalkthroughStore(pinia);
  const record: Walkthrough = {
    sessionId: 's', id: 'walk', title: 'Review', status: 'running', layout: 'sidebar',
    source: 'live', createdAt: 1, targetDir: '', steps: ['A', 'B'].map((label, i) => ({
      id: label, label, index: i + 1, path: '', intent: '', note: '', outcome: 'pending',
    })),
  };
  store.bySession.set('s', record);
  await flushPromises();
  expect(pane.get('select').element.value).toBe('sidebar');
  await pane.get('nav button').trigger('click');
  expect(pane.text()).toContain('Step 1 / 2');
  expect(store.currentStep('s')?.label).toBe('B');
  await pane.get('select').setValue('slides');
  expect(walkthroughClient.walkthroughSetLayout).toHaveBeenCalledWith('s', 'walk', 'slides');
  store.bySession.set('s', { ...store.active('s')!, layout: 'slides' });
  await flushPromises();
  expect(pane.get('li[aria-current]').attributes('title')).toContain('A');
  store.bySession.set('s', { ...record, id: 'next', layout: 'frame' });
  await flushPromises();
  expect(pane.get('select').element.value).toBe('frame');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(walkthroughClient.walkthroughSetLayout).mockRejectedValueOnce(new Error('IPC failed'));
  await pane.get('select').setValue('sidebar');
  await flushPromises();
  expect(pane.get('[role="alert"]').text()).toContain('Could not save');
  expect(pane.get('select').element.disabled).toBe(false);
  expect(pane.get('select').element.value).toBe('frame');
  expect(log).toHaveBeenCalled();
  log.mockRestore();
  expect(pane.text()).toContain('Step 2 / 2');
  pane.unmount();
});

it.each(['frame', 'slides', 'sidebar'] as const)('contains design steps in %s', async layout => {
  const pinia = createPinia();
  const pane = mount(WalkthroughPane, { global: { plugins: [pinia] } });
  await flushPromises();
  const store = useWalkthroughStore(pinia);
  const record: Walkthrough = {
    sessionId: 's', id: 'w', title: 'Design', status: 'running', layout, source: 'design',
    createdAt: 1, targetDir: '', steps: [{
      id: 'one', index: 1, label: 'Plan', path: '', intent: '', note: '', outcome: 'pending',
      content: { format: 'md', body: '```mermaid\ngraph LR\nA-->B\n```' },
    }],
  };
  store.bySession.set('s', record);
  await flushPromises();
  expect(pane.get('iframe').attributes()).toMatchObject({ sandbox: 'allow-scripts', referrerpolicy: 'no-referrer', src: 'helm-artifact://doc/?k=token' });
  expect(artifactsClient.artifactPrepareRender).toHaveBeenLastCalledWith(expect.stringContaining('class="mermaid"'));
  store.bySession.set('s', { ...record, steps: [{ ...record.steps[0], frameAttachmentId: 'pic',
    content: { format: 'html', body: '<b id="untrusted">Mock</b>' } }] });
  await flushPromises();
  expect(artifactsClient.artifactPrepareRender).toHaveBeenLastCalledWith(expect.stringContaining('untrusted'));
  expect(pane.find('#untrusted').exists()).toBe(false);
  await pane.get('button[aria-label="Show frame"]').trigger('click');
  expect(pane.get('img').attributes('src')).toContain('data:image');
  await pane.get('button[aria-label="Show content"]').trigger('click');
  expect(pane.get('iframe').isVisible()).toBe(true);
  pane.unmount();
});

it('discards late documents and reports preparation errors without displaying stale content', async () => {
  const prepare = vi.mocked(artifactsClient.artifactPrepareRender);
  let finish!: (nonce: string) => void;
  prepare.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = mount(StepContent, { props: { content: { format: 'md', body: 'one' }, hasFrame: false } });
  await view.setProps({ content: { format: 'md', body: 'two' } });
  finish('late');
  await flushPromises();
  expect(view.get('iframe').attributes('src')).toContain('token');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  prepare.mockRejectedValueOnce(new Error('offline'));
  await view.setProps({ content: { format: 'md', body: 'three' } });
  await flushPromises();
  expect(view.find('iframe').exists()).toBe(false);
  expect(view.get('[role="alert"]').text()).toContain('Could not load');
  expect(log).toHaveBeenCalled();
  log.mockRestore();
  view.unmount();
});

it('routes only focused Alt navigation and preserves the input and native word editing', async () => {
  const pinia = createPinia();
  const pane = mount(WalkthroughPane, { attachTo: document.body, global: { plugins: [pinia] } });
  let focused = false;
  const stop = installKeyRouter({
    getActiveSessionId: () => 's', getFocusedPane: () => focused ? 'walkthrough' : 'chat',
    isPaneVisible: () => true, isModalOpen: () => false,
  });
  try {
    await flushPromises();
    const store = useWalkthroughStore(pinia);
    const record: Walkthrough = {
      sessionId: 's', id: 'walk', title: 'Review', status: 'running', layout: 'frame',
      source: 'live', createdAt: 1, targetDir: '', steps: ['A', 'B'].map((label, i) => ({
        id: label, label, index: i + 1, path: '', intent: '', note: '', outcome: 'pending',
      })),
    };
    store.bySession.set('s', record);
    await flushPromises();
    const input = pane.get('input').element;
    input.focus();
    await pane.get('input').setValue('two words');
    const key = (key: string, mods: KeyboardEventInit = { altKey: true }) =>
      input.dispatchEvent(new KeyboardEvent('keydown', { key, ...mods, bubbles: true, cancelable: true }));
    expect(key('ArrowLeft')).toBe(true);
    focused = true;
    expect(key('a', {})).toBe(true);
    expect(key('ArrowLeft', { ctrlKey: true })).toBe(true);
    expect(key('ArrowLeft')).toBe(false);
    await flushPromises();
    expect(document.activeElement).toBe(input);
    expect(pane.text()).toContain('Viewing an earlier step');
    expect(pane.get('.progress [aria-current]').attributes('title')).toContain('A');
    expect(pane.get('.progress .live').attributes('title')).toContain('B');
    expect(walkthroughClient.walkthroughSetViewedStep).toHaveBeenCalledWith('s', 'walk', 'A');
    expect(key('ArrowRight')).toBe(false);
    expect(key('ArrowLeft')).toBe(false);
    expect(key('End')).toBe(false);
    await flushPromises();
    expect(pane.text()).toContain('Step 2 / 2');
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('two words');

    records.set('s', { ...record, status: 'ended', liveStepId: 'B', userViewedStepId: 'B' });
    await store.load('s');
    await flushPromises();
    expect(pane.find('input').exists()).toBe(false);
    expect(pane.find('select').exists()).toBe(false);
    expect(pane.find('[aria-label="Pause"]').exists()).toBe(false);
    await expect(store.interject('s', 'comment', 'blocked')).rejects.toThrow(/unavailable/);
    for (const [key, index] of [['ArrowLeft', 1], ['ArrowRight', 2], ['ArrowLeft', 1], ['End', 2]] as const) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key, altKey: true, bubbles: true }));
      await flushPromises();
      expect(pane.text()).toContain('Step ' + index + ' / 2');
      expect(store.active('s')).toBeNull();
    }
  } finally {
    records.delete('s');
    stop();
    pane.unmount();
  }
});

it('restores independent drafts after switching and starts a replacement empty', async () => {
  const alpha: Walkthrough = {
    sessionId: 'a', id: 'one', title: 'Alpha', status: 'running', layout: 'frame',
    source: 'live', createdAt: 1, targetDir: '', steps: [],
  };
  records.set('a', alpha);
  records.set('b', { ...alpha, sessionId: 'b', id: 'two', title: 'Bravo' });
  state.activeSessionId = 'a';
  const pane = mount(WalkthroughPane, { global: { plugins: [createPinia()] } });
  try {
    await flushPromises();
    await pane.get('input').setValue('keep me');
    state.activeSessionId = 'b';
    await flushPromises();
    expect(pane.get('input').element.value).toBe('');
    await pane.get('input').setValue('bravo draft');
    state.activeSessionId = 'a';
    await flushPromises();
    expect(pane.get('input').element.value).toBe('keep me');
    records.set('a', { ...alpha, id: 'new' });
    state.activeSessionId = 'b';
    await flushPromises();
    expect(pane.get('input').element.value).toBe('bravo draft');
    state.activeSessionId = 'a';
    await flushPromises();
    expect(pane.get('input').element.value).toBe('');
  } finally {
    pane.unmount();
    state.activeSessionId = 's';
    records.clear();
  }
});
