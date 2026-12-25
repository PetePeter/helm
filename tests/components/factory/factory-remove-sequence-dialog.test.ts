/**
 * The question behind the X on a sequence's band. Real dialog over a faked IPC client.
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import FactoryRemoveSequenceDialog from '../../../renderer/components/factory/FactoryRemoveSequenceDialog.vue';
import ConfirmDialog from '../../../renderer/components/modals/ConfirmDialog.vue';
import { useModalStack } from '../../../renderer/composables/useModalStack.js';
import type { SequenceRemovalQuestion } from '../../../src/session/factory-close.js';

const mocks = vi.hoisted(() => ({ ask: vi.fn(), remove: vi.fn() }));
vi.mock('../../../renderer/ipc/clients.js', () => ({
  factoryClient: { factoryRemoveSequenceQuestion: mocks.ask, factoryRemoveSequence: mocks.remove },
}));

const sm = { sessionId: 'sm', name: 'SM Calc', manager: true, locked: false };
const w1 = { sessionId: 'w1', name: 'P-1 Add', manager: false, locked: true };
const w2 = { sessionId: 'w2', name: 'P-2 Sub', manager: false, locked: false };
const question = (extra: Partial<SequenceRemovalQuestion> = {}): SequenceRemovalQuestion =>
  ({ factoryId: 'f1', sequenceId: 's1', title: 'Calc', members: [], plans: [], staying: [], ...extra });
const DONE = { removed: true, closedSessionIds: [], resetPlans: [], leftBehind: [] };

let wrapper: VueWrapper | undefined;
afterEach(() => { wrapper?.unmount(); wrapper = undefined; document.body.innerHTML = ''; vi.resetAllMocks(); });

async function open(asked: SequenceRemovalQuestion) {
  mocks.ask.mockResolvedValue(asked);
  wrapper = mount(FactoryRemoveSequenceDialog, { props: { factoryId: 'f1', sequence: { id: 's1', title: 'Calc' } }, attachTo: document.body });
  await flushPromises();
}
const text = () => document.querySelector('.modal')?.textContent ?? '';
const press = async (button: string) => {
  (wrapper!.findComponent(ConfirmDialog).vm as unknown as { handleButton: (b: string) => boolean }).handleButton(button);
  await flushPromises();
};
const focused = () => document.querySelector('.app-button--focused')?.textContent?.trim();

describe('remove sequence question', () => {
  it('names who stops and what is reset, starts on Cancel, asks for no typing, and sends back what it named', async () => {
    await open(question({ members: [sm, w1, w2], plans: ['P-1'], staying: ['Mine'] }));
    for (const part of ['Remove Calc from this factory?', 'manager SM Calc', '2 workers and reviewers: P-1 Add (locked), P-2 Sub', 'Mine', 'P-1', 'uncommitted files']) expect(text()).toContain(part);
    expect(document.querySelector('input')).toBeNull();
    expect(focused()).toBe('Cancel');
    mocks.remove.mockResolvedValue(DONE);
    await press('DPadRight');
    await press('A');
    expect(mocks.remove).toHaveBeenCalledWith('f1', 's1', { sessionIds: ['sm', 'w1', 'w2'] });
    expect(wrapper!.emitted('close')).toHaveLength(1);
  });

  it('nothing running: says so', async () => {
    await open(question());
    expect(text()).toContain('none of its sessions is running');
  });

  it('gives the pad and keyboard back when its parent drops it', async () => {
    await open(question());
    expect(useModalStack().handleInput('DPadDown')).toBe(true);
    wrapper!.unmount();
    wrapper = undefined;
    expect(useModalStack().handleInput('DPadDown')).toBe(false);
  });

  it('removed, but a session could not be closed: says which one and stays until Close', async () => {
    await open(question({ members: [sm] }));
    mocks.remove.mockResolvedValue({ ...DONE, leftBehind: ['SM Calc: held'] });
    await press('DPadRight');
    await press('A');
    expect(text()).toContain('Calc was removed');
    expect(text()).toContain('SM Calc: held');
    expect(focused()).toBe('Close');
    expect(wrapper!.emitted('close')).toBeUndefined();
    await press('A');
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    expect(wrapper!.emitted('close')).toHaveLength(1);
  });

  it('A on the opening focus cancels', async () => {
    await open(question());
    await press('A');
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(wrapper!.emitted('close')).toHaveLength(1);
  });

  it('asks again, back on Cancel, when someone else would stop', async () => {
    await open(question({ members: [sm] }));
    mocks.remove.mockResolvedValueOnce({ removed: false, question: question({ members: [sm, w2] }) });
    await press('DPadRight');
    await press('A');
    expect(wrapper!.emitted('close')).toBeUndefined();
    expect(text()).toContain('This changed');
    expect(text()).toContain('P-2 Sub');
    expect(focused()).toBe('Cancel');
    mocks.remove.mockResolvedValueOnce(DONE);
    await press('DPadRight');
    await press('A');
    expect(mocks.remove).toHaveBeenLastCalledWith('f1', 's1', { sessionIds: ['sm', 'w2'] });
    expect(wrapper!.emitted('close')).toHaveLength(1);
  });

  it('a double press removes once', async () => {
    await open(question());
    let finish = (_: unknown) => {};
    mocks.remove.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    await press('DPadRight');
    await press('A');
    await press('A');
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    finish(DONE);
    await flushPromises();
    expect(wrapper!.emitted('close')).toHaveLength(1);
  });

  it('shows why it could not be removed and stays open', async () => {
    await open(question());
    mocks.remove.mockRejectedValue(new Error("Error invoking remote method 'factory:remove-sequence': Error: not part of factory"));
    await press('DPadRight');
    await press('A');
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('not part of factory');
    expect(wrapper!.emitted('close')).toBeUndefined();
  });
});
