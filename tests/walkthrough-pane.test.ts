// @vitest-environment jsdom
import { installKeyRouter } from '../renderer/keyboard/router.js';
import { mount, flushPromises } from '@vue/test-utils';
import { reactive } from 'vue';
import { createPinia } from 'pinia';
import { expect, it, vi } from 'vitest';
import StepContent from '../renderer/components/dock/walkthrough/StepContent.vue';
import WalkthroughPane from '../renderer/components/dock/WalkthroughPane.vue';
import { artifactsClient, walkthroughClient } from '../renderer/ipc/clients.js';
import { useChipBarStore } from '../renderer/stores/chip-bar.js';
import { bindWalkthroughDock, useWalkthroughStore } from '../renderer/stores/walkthrough.js';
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

it('offers skip and compares the linked frames in recap', async () => {
  const pinia = createPinia();
  const pane = mount(WalkthroughPane, { global: { plugins: [pinia] } });
  await flushPromises();
  const store = useWalkthroughStore(pinia);
  const original = { id: 'one', label: 'Rows', index: 1, intent: '', path: '', note: '', outcome: 'fail' as const, frameAttachmentId: 'old' };
  const record: Walkthrough = {
    sessionId: 's', id: 'w', title: 'Checkout', status: 'running', layout: 'frame',
    source: 'live', createdAt: 1, targetDir: '', steps: [original],
    issues: [{ stepId: 'one', planId: 'plan', status: 'fixed' }],
  };
  store.bySession.set('s', record);
  await flushPromises();
  await pane.get('[aria-label="Skip recap for Rows"]').trigger('click');
  expect(walkthroughClient.walkthroughSkipRecap).toHaveBeenCalledWith('s', 'w', 'one');
  store.bySession.set('s', { ...record, steps: [original, { ...original, id: 'two', index: 2, recapOf: 'one', frameAttachmentId: 'new' }] });
  await flushPromises();
  expect(pane.get('.comparison').text()).toContain('BeforeAfter');
  expect(pane.findAll('.comparison img')).toHaveLength(2);
  pane.unmount();
});

it('follows published frames, captions and outcome changes without a separate feedback box', async () => {
  const pinia = createPinia();
  const pane = mount(WalkthroughPane, { global: { plugins: [pinia] } });
  await flushPromises();
  const store = useWalkthroughStore(pinia);
  const record: Walkthrough = {
    sessionId: 's', id: 'w', title: 'Patient list', status: 'running', layout: 'frame',
    source: 'live', createdAt: 1, targetDir: '', steps: [{
      id: 'one', index: 1, label: 'Paging', path: 'Login → Patients', intent: 'Check rows',
      outcome: 'pass', note: 'Five rows', frameAttachmentId: 'frame', frames: [{ frameId: 'frame' }, { frameId: 'two', label: 'After' }],
    }],
  };
  store.bySession.set('s', record);
  await flushPromises();
  for (const field of ['Patient list', 'Step 1 / 1', 'Paging', 'Login → Patients', 'Check rows']) {
    expect(pane.text()).toContain(field);
  }
  expect(pane.get('footer').text()).not.toMatch(/How I got here|What I'm showing|Outcome/);
  expect(pane.get('footer .badge + small').text()).toBe('Five rows');
  store.bySession.set('s', { ...record, steps: [{ ...record.steps[0], captions: ['<b>Plain</b>', 'Next'] }],
    pendingQuestion: { id: 'q', question: 'Continue?', options: ['Yes', 'No'], stepId: 'one' } });
  await flushPromises();
  expect(pane.get('[role="log"]').text()).toContain('<b>Plain</b>');
  expect(pane.text()).toContain('Continue?');
  await pane.get('.question button').trigger('click');
  expect(walkthroughClient.walkthroughAnswer).toHaveBeenCalledWith('s', 'w', 'q', 'Yes');
  expect(pane.get('img').attributes('src')).toBe('data:image/png;base64,AAAA');
  const picker = pane.get('select[aria-label="Frame"]');
  expect(picker.text()).toContain('After');
  await picker.setValue('two');
  expect(walkthroughClient.walkthroughSelectFrame).toHaveBeenCalledWith('s', 'w', 'one', 'two');
  const img = pane.get('img');
  Object.defineProperties(img.element, { naturalWidth: { value: 800 }, naturalHeight: { value: 600 } });
  const ctx = { beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), clearRect: vi.fn(), strokeRect: vi.fn() };
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  await img.trigger('load');
  context.mockRestore();
  const canvas = pane.get('canvas');
  Object.assign(canvas.element, {
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 400, height: 300 }),
    setPointerCapture: vi.fn(),
    getContext: () => ctx,
  });
  expect(pane.find('[aria-label="Box"]').exists()).toBe(false);
  await pane.get('[aria-label="Draw"]').trigger('click');
  await pane.get('[aria-label="Box"]').trigger('click');
  let finishPause!: () => void;
  const interject = vi.mocked(walkthroughClient.walkthroughInterject);
  interject.mockClear().mockImplementationOnce(() => new Promise<void>(resolve => { finishPause = resolve; }));
  canvas.element.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 2, clientX: 20, clientY: 40 }));
  expect(walkthroughClient.walkthroughInterject).toHaveBeenCalledWith('s', 'w', 'one', 'pause', '');
  expect(walkthroughClient.walkthroughFreeze).toHaveBeenCalledWith('s', 'w', 'one', 'frame');
  canvas.element.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2, clientX: 50, clientY: 80 }));
  await flushPromises();
  expect(walkthroughClient.walkthroughInk).toHaveBeenCalledWith('s', 'w', 'one', 'frame',
    { tool: 'box', points: [{ x: 20, y: 40 }, { x: 80, y: 120 }] }, expect.any(String));
  canvas.element.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 3, clientX: 30, clientY: 45 }));
  canvas.element.dispatchEvent(new PointerEvent('pointerup', { pointerId: 3, clientX: 60, clientY: 90 }));
  await flushPromises();
  expect(interject).toHaveBeenCalledTimes(1);
  expect(walkthroughClient.walkthroughInk).toHaveBeenCalledWith('s', 'w', 'one', 'frame',
    { tool: 'box', points: [{ x: 40, y: 50 }, { x: 100, y: 140 }] }, expect.any(String));
  finishPause();
  await flushPromises();
  expect(pane.get('select.pass option[value=reset]').text()).toBe('pass');
  const pen = { tool: 'pen' as const, points: [{ x: 11, y: 33 }] };
  const remote = { ...pen, author: 'mobile:a' };
  const ink = { stepId: 'one', frameAttachmentId: 'frame', color: '#112233', strokes: [remote] };
  store.bySession.set('s', { ...record, frozen: true, annotations: [ink] });
  await flushPromises();
  expect(ctx.lineTo).toHaveBeenCalledWith(11, 33);
  const undo = pane.findAll('button').find(button => button.text() === 'Undo')!;
  expect(undo.element.disabled).toBe(true);
  store.bySession.set('s', { ...record, frozen: true, annotations: [{ ...ink, strokes: [pen, remote] }] });
  await flushPromises();
  expect(undo.element.disabled).toBe(false);
  store.bySession.set('s', { ...record, status: 'ended' });
  await flushPromises();
  expect(pane.find('img').exists()).toBe(true);
  expect(pane.find('[aria-label="Pen"]').exists()).toBe(false);
  expect(pane.find('[aria-label="Draw"]').exists()).toBe(false);
  expect(pane.find('select[aria-label="Frame"]').exists()).toBe(false);
  store.bySession.set('s', record);
  await flushPromises();
  expect(pane.find('input').exists()).toBe(false);
  store.bySession.set('s', { ...record, steps: [...record.steps, {
    ...record.steps[0], index: 2, id: 'two', outcome: 'fail', frameAttachmentId: undefined,
  }] });
  await flushPromises();
  expect(pane.text()).toContain('Step 2 / 2');
  expect(pane.get('select.fail option[value=reset]').text()).toBe('fail');
  expect(pane.find('img').exists()).toBe(false);
  expect(pane.findAll('button').some(button => button.text() === 'Send')).toBe(false);
  let finish!: () => void;
  vi.mocked(walkthroughClient.walkthroughInterject).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  expect(pane.get('[aria-label="Pause"]').attributes('disabled')).toBeUndefined();
  await pane.get('[aria-label="Pause"]').trigger('click');
  expect(pane.get('[aria-label="Pause"]').attributes('disabled')).toBeDefined();
  finish();
  expect(walkthroughClient.walkthroughInterject).toHaveBeenCalledWith('s', 'w', 'two', 'pause', '');
  await flushPromises();
  vi.mocked(walkthroughClient.walkthroughInterject).mockRejectedValueOnce(new Error('offline'));
  await pane.get('[aria-label="Pause"]').trigger('click');
  await flushPromises();
  expect(pane.get('[role="alert"]').text()).toContain('Delivery failed');
  expect(pane.get('[aria-label="Pause"]').attributes('disabled')).toBeUndefined();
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
  vi.mocked(walkthroughClient.walkthroughSetLayout).mockClear();
  store.bySession.set('s', { ...record, id: 'next', layout: 'frame', status: 'ended' });
  await flushPromises();
  await pane.get('select[aria-label="Layout"]').setValue('sidebar');
  expect(pane.find('.sidebar-layout').exists()).toBe(true);
  expect(walkthroughClient.walkthroughSetLayout).not.toHaveBeenCalled();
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

it('only replaces the detached owner and reactivates its dock on close if still selected', async () => {
  const pinia = createPinia();
  const pane = mount(WalkthroughPane, { global: { plugins: [pinia] } });
  const store = useWalkthroughStore(pinia);
  const activateDockPane = vi.fn();
  const stop = bindWalkthroughDock(store, () => state.activeSessionId, activateDockPane);
  const changed = vi.mocked(walkthroughClient.onWalkthroughWindowChanged).mock.calls.at(-1)![0];
  try {
    changed('s');
    await flushPromises();
    expect(pane.text()).toContain('Focus Walkthrough window');
    state.activeSessionId = 'other';
    await flushPromises();
    expect(pane.text()).toContain('No active walkthrough');
    expect(pane.text()).not.toContain('Focus Walkthrough window');
    changed(null);
    expect(activateDockPane).not.toHaveBeenCalled();
    state.activeSessionId = 's';
    changed('s');
    changed(null);
    await flushPromises();
    expect(activateDockPane).toHaveBeenCalledExactlyOnceWith('walkthrough');
    expect(pane.text()).not.toContain('Focus Walkthrough window');
  } finally {
    stop();
    state.activeSessionId = 's';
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

it('queues exploratory cases without a frame or bug', async () => {
  const pinia = createPinia();
  state.activeSessionId = 'case-session';
  const pane = mount(WalkthroughPane, { global: { plugins: [pinia] } });
  await flushPromises();
  const store = useWalkthroughStore(pinia);
  store.bySession.set('case-session', {
    sessionId: 'case-session', id: 'w', title: 'Patients', status: 'running', layout: 'frame',
    source: 'live', createdAt: 1, targetDir: '', steps: [{
      id: 'one', index: 1, label: 'Rows', path: '', intent: '', outcome: 'pass', note: '', suggestedMode: 'wait',
    }],
  });
  await flushPromises();
  const justTry = () => pane.findAll('button').find(button => button.text().startsWith('Just try this'))!;
  await justTry().trigger('click');
  expect(pane.text()).toContain('Presenter suggests wait');
  await pane.get('textarea').setValue('100 patients');
  await pane.get('dialog').findAll('button').find(b => b.text().startsWith('Just try this'))!.trigger('click');
  await flushPromises();
  expect(walkthroughClient.walkthroughInterject).toHaveBeenCalledWith('case-session', 'w', 'one', 'case', '100 patients', 'queue');
  pane.unmount();
  state.activeSessionId = 's';
});

it('derives an issue title and shows the sidebar link even if notification fails', async () => {
  const pinia = createPinia();
  const pane = mount(WalkthroughPane, { global: { plugins: [pinia] } });
  await flushPromises();
  const store = useWalkthroughStore(pinia);
  const record: Walkthrough = {
    sessionId: 's', id: 'w', title: 'Review', status: 'running', layout: 'sidebar', userViewedStepId: 'one', liveStepId: 'one',
    source: 'live', createdAt: 1, targetDir: 'project', frozen: true, steps: [{
      id: 'one', index: 1, label: 'Paging', path: '/list', intent: 'Check rows', outcome: 'pass', note: '', frameAttachmentId: 'f',
    }],
    annotations: [{ stepId: 'one', frameAttachmentId: 'f', color: '#112233', strokes: [{ tool: 'pen', points: [{ x: 2, y: 1 }] }] }],
  };
  store.bySession.set('s', record);
  await flushPromises();
  const button = (text: string) => pane.findAll('button').find(b => b.text() === text)!;
  vi.mocked(walkthroughClient.walkthroughInterject).mockImplementationOnce(async () => {
    store.bySession.set('s', { ...record, steps: [{ ...record.steps[0], verdict: 'fail' }] });
    throw new Error('offline');
  });
  await pane.find('select[aria-label^="Reviewer"]').setValue('fail');
  await flushPromises();
  expect(walkthroughClient.walkthroughInterject).toHaveBeenCalledWith('s', 'w', 'one', 'verdict', 'fail');
  expect(pane.text()).toContain('Saved, not delivered to presenter');
  await pane.get('[aria-label="Issue comment"]').setValue('Empty list');
  vi.mocked(walkthroughClient.walkthroughFileIssue).mockResolvedValueOnce(false);
  await button('Fix now (wait)').trigger('click');
  await flushPromises();
  expect(walkthroughClient.walkthroughFileIssue).toHaveBeenCalledWith('s', 'w', 'one', 'f', 'Empty list', 'Empty list', 'wait');
  await pane.get('[aria-label="Draw"]').trigger('click');
  await button('Clear').trigger('click');
  expect(walkthroughClient.walkthroughInk).toHaveBeenCalledWith('s', 'w', 'one', 'f', 'clear');
  expect(pane.text()).toContain('Issue filed, but presenter notification failed.');
  store.bySession.set('s', { ...record, frozen: false, issues: [
    { planId: 'id', humanId: 'P-42', stepId: 'one', status: 'investigating' },
    { planId: 'agent', humanId: 'P-43', stepId: 'one', status: 'investigating', author: 'agent' },
  ] });
  await flushPromises();
  const openPlan = vi.spyOn(useChipBarStore(pinia), 'openPlan').mockResolvedValue();
  await button('P-42 · investigating · User').trigger('click');
  expect(openPlan).toHaveBeenCalledWith('id', 's');
  expect(pane.get('nav').text()).toContain('P-42 · investigating · User');
  expect(pane.get('nav').text()).toContain('P-43 · investigating · Agent');
  store.bySession.set('s', { ...store.bySession.get('s')!, layout: 'frame' });
  await flushPromises();
  expect(pane.text()).toContain('P-43 · investigating · Agent');
  for (const layout of ['sidebar', 'frame', 'slides'] as const) {
    store.bySession.set('s', { ...record, layout, frozen: false, issues: [{ planId: 'id', humanId: 'P-42', stepId: 'one', status: 'fixed' }] });
    await flushPromises();
    expect(pane.text()).toContain('P-42 · fixed · User');
  }
  await pane.get('.recap button').trigger('click');
  expect(openPlan).toHaveBeenCalledTimes(2);
  expect(openPlan).toHaveBeenLastCalledWith('id', 's');
  expect(pane.text()).not.toContain('File issue');
  pane.unmount();
});
