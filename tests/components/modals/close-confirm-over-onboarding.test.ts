/**
 * "Close Helm?" while the first-run Welcome window is open: the question must be
 * in front and own the input, and Cancel must lead back to Welcome.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { readFileSync } from 'fs';
import { join } from 'path';
import CloseConfirmModal from '../../../renderer/components/modals/CloseConfirmModal.vue';
import FirstRunOnboarding from '../../../renderer/components/modals/FirstRunOnboarding.vue';
import { useFirstRunOnboarding } from '../../../renderer/composables/useFirstRunOnboarding.js';
import { useModalKeyboardBridge } from '../../../renderer/composables/useModalKeyboardBridge.js';
import { useModalStack } from '../../../renderer/composables/useModalStack.js';

const stack = useModalStack();
let unmount: (() => void) | null = null;

async function openBoth() {
  const flow = useFirstRunOnboarding({
    getCompleted: async () => false,
    setCompleted: async () => ({ success: true }),
    getTools: async () => [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }],
    getProjects: async () => [{ name: 'Demo', canonicalPath: 'C:\\work\\demo' }],
    browseDirectory: async () => null,
    createProject: async () => ({ success: true }),
    spawnSession: async () => true,
    openSettings: vi.fn(),
    openPane: vi.fn(),
  });
  const question = ref(false);
  const confirm = vi.fn();
  const cancel = vi.fn();
  const wrapper = mount(defineComponent(() => () => [
    h(CloseConfirmModal, {
      visible: question.value,
      sessionName: 'Helm',
      mode: 'app',
      'onUpdate:visible': (value: boolean) => { question.value = value; },
      onConfirm: confirm,
      onCancel: cancel,
    }),
    h(FirstRunOnboarding, { flow }),
  ]), { attachTo: document.body });
  unmount = () => wrapper.unmount();
  await flow.initialize();
  await flushPromises();
  question.value = true;
  await flushPromises();
  return { flow, question, confirm, cancel };
}

function press(key: string): void {
  useModalKeyboardBridge().handler(new KeyboardEvent('keydown', { key }));
}

function layer(file: string, selector: string): number {
  const source = readFileSync(join(__dirname, '../../../renderer/components', file), 'utf8');
  return Number(source.match(new RegExp(`\\.${selector}\\s*\\{\\s*z-index:\\s*(\\d+)`))?.[1]);
}

beforeEach(() => stack.clear());
afterEach(() => {
  unmount?.();
  unmount = null;
  stack.clear();
});

describe('Close Helm question over the Welcome window', () => {
  it('is drawn above Welcome and the profile switcher', async () => {
    await openBoth();
    const overlay = document.querySelector('[aria-label="Close Helm confirmation"]');
    expect(overlay?.classList.contains('confirm-overlay--on-top')).toBe(true);

    const question = layer('modals/ConfirmDialog.vue', 'confirm-overlay--on-top');
    expect(question).toBeGreaterThan(layer('modals/FirstRunOnboarding.vue', 'onboarding-overlay'));
    expect(question).toBeGreaterThan(layer('profiles/ProfileSwitcher.vue', 'profile-switcher-overlay'));
  });

  it('takes keyboard input instead of Welcome', async () => {
    const { flow, confirm } = await openBoth();
    press('ArrowDown');
    expect(flow.selectedCli.value).toBe('one');
    press('ArrowRight');
    press('Enter');
    expect(confirm).toHaveBeenCalledOnce();
    expect(flow.stage.value).toBe('cli');
  });

  it('keeps input and focus when Welcome changes stage underneath', async () => {
    const { flow, cancel } = await openBoth();
    flow.stage.value = 'success';
    await flushPromises();

    expect(stack.topId.value).toBe('close-confirm');
    expect(document.activeElement).toBe(document.body);
    stack.handleInput('B');
    expect(cancel).toHaveBeenCalledOnce();
    expect(flow.visible.value).toBe(true);
  });

  it('gives input and focus back to Welcome on Cancel, with the keys of its current stage', async () => {
    const { flow } = await openBoth();
    flow.stage.value = 'prompt';
    await flushPromises();
    press('Escape');
    await flushPromises();

    expect(stack.topId.value).toBe('first-run-onboarding');
    expect(stack.topInterceptKeys.value.has('enter')).toBe(false);
    expect(document.activeElement?.classList.contains('onboarding-primary')).toBe(true);
    stack.handleInput('B');
    expect(flow.stage.value).toBe('directory');
  });
});
