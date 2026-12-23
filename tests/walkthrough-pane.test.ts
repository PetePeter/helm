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
    walkthroughWindow: vi.fn(async () => null),
    onWalkthroughWindowChanged: vi.fn(() => () => {}),
    walkthroughSetViewedStep: vi.fn(async (session: string, id: string, target: string | null) => {
      const store = useWalkthroughStore();
      const record = store.displayed(session)!;
      store.bySession.set(session, { ...record, userViewedStepId: target ?? record.steps.at(-1)?.id });
    }),
    walkthroughAnswer: vi.fn(),
    walkthroughCapture: vi.fn(async () => ({ frameId: 'snap', width: 800, height: 600 })),
    walkthroughSelectFrame: vi.fn(),
    walkthroughFreeze: vi.fn(async () => {}),
    walkthroughInk: vi.fn(async () => {}),
    walkthroughFileIssue: vi.fn(),
    walkthroughInterject: vi.fn(async () => {}),
    walkthroughSkipRecap: vi.fn(),
    walkthroughSetLayout: vi.fn(),
    walkthroughList: async (id: string) => records.has(id) ? [records.get(id)!] : [],
    onWalkthroughChanged: () => () => {},
    walkthroughFrame: async () => 'data:image/png;base64,AAAA',
  },
}));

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
  await pane.get('iframe').trigger('load');
  store.bySession.set('s', { ...record, status: 'ended' });
  await flushPromises();
  await pane.get('iframe').trigger('load');
  expect(pane.find('[aria-label="Draw"]').exists()).toBe(false);
  store.bySession.set('s', record);
  await flushPromises();
  // Nothing to capture yet, and entering draw mode here would hide the pencil with no toolbar.
  expect(pane.find('[aria-label="Draw"]').exists()).toBe(false);
  await pane.get('iframe').trigger('load');
  await pane.get('[aria-label="Draw"]').trigger('click');
  // The floating pencil would otherwise be baked into the captured frame.
  expect(pane.find('[aria-label="Draw"]').exists()).toBe(false);
  const surface = pane.get('canvas').element;
  const ctx = { beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), clearRect: vi.fn() };
  Object.assign(surface, {
    getContext: () => ctx,
    getBoundingClientRect: () => ({ x: 10, y: 20, left: 10, top: 20, width: 400, height: 300 }),
    setPointerCapture: vi.fn(),
  });
  surface.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: 20, clientY: 40 }));
  expect(walkthroughClient.walkthroughCapture).toHaveBeenCalledWith('s', 'w', 'one',
    { x: 10, y: 20, width: 400, height: 300 });
  await flushPromises();
  surface.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 25, clientY: 50 }));
  expect([surface.width, surface.height]).toEqual([400, 300]);
  expect(ctx.lineTo).toHaveBeenLastCalledWith(15, 30);
  expect(ctx.stroke).toHaveBeenCalled();
  surface.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: 30, clientY: 60 }));
  await flushPromises();
  expect(walkthroughClient.walkthroughInk).toHaveBeenLastCalledWith('s', 'w', 'one', 'snap',
    { tool: 'pen', points: [{ x: 20, y: 40 }, { x: 30, y: 60 }, { x: 40, y: 80 }] }, expect.any(String));
  const captured = { ...record, frozen: true, steps: [{ ...record.steps[0], frameAttachmentId: 'snap' }] };
  store.bySession.set('s', captured);
  await flushPromises();
  expect(pane.find('.tools [aria-label="Pen"]').exists()).toBe(true);
  expect(pane.get('img').attributes('src')).toContain('data:image');
  await pane.findAll('.tools button').find(b => b.text() === 'Done')!.trigger('click');
  expect(pane.find('.tools').exists()).toBe(false);
  expect(pane.get('dialog').text()).toContain('Raise issue');
  store.bySession.set('s', { ...record, steps: [{ ...record.steps[0], frameAttachmentId: 'pic',
    content: { format: 'html', body: '<b id="untrusted">Mock</b>' } }] });
  await flushPromises();
  expect(artifactsClient.artifactPrepareRender).toHaveBeenLastCalledWith(expect.stringContaining('untrusted'));
  expect(pane.find('#untrusted').exists()).toBe(false);
  await pane.get('button[aria-label="Show frame"]').trigger('click');
  expect(pane.get('img').attributes('src')).toContain('data:image');
  await pane.get('button[aria-label="Show content"]').trigger('click');
  expect(pane.get('iframe').isVisible()).toBe(true);
  await pane.get('[aria-label="Draw"]').trigger('click');
  expect(pane.get('iframe').element.style.display).toBe('none');
  expect(pane.find('.tools [aria-label="Pen"]').exists()).toBe(true);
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

it('routes only focused Alt navigation and preserves control focus and native shortcuts', async () => {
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
    const input = pane.get<HTMLButtonElement>('[aria-label="Pause"]').element;
    input.focus();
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

    records.set('s', { ...record, status: 'ended', liveStepId: 'B', userViewedStepId: 'B' });
    await store.load('s');
    await flushPromises();
    expect(pane.find('input').exists()).toBe(false);
    expect(pane.findAll('select').map(s => s.attributes('aria-label'))).toEqual(['Layout']);
    expect(pane.find('[aria-label="Pause"]').exists()).toBe(false);
    await expect(store.interject('s', 'pause')).rejects.toThrow(/unavailable/);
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

it('keeps feedback in session chat across switches and replacements', async () => {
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
    expect(pane.find('input, textarea').exists()).toBe(false);
    state.activeSessionId = 'b';
    await flushPromises();
    expect(pane.find('input, textarea').exists()).toBe(false);
    state.activeSessionId = 'a';
    await flushPromises();
    expect(pane.find('input, textarea').exists()).toBe(false);
    records.set('a', { ...alpha, id: 'new' });
    state.activeSessionId = 'b';
    await flushPromises();
    expect(pane.find('input, textarea').exists()).toBe(false);
    state.activeSessionId = 'a';
    await flushPromises();
    expect(pane.find('input, textarea').exists()).toBe(false);
  } finally {
    pane.unmount();
    state.activeSessionId = 's';
    records.clear();
  }
});
