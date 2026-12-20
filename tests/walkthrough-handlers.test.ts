import { expect, it, vi } from 'vitest';
import { registerWalkthroughHandlers } from '../src/electron/ipc/walkthrough-handlers.js';
import { WalkthroughManager } from '../src/session/walkthrough-manager.js';

function setup() {
  const manager = new WalkthroughManager({ load: () => [], save: () => {} });
  const record = manager.start({ sessionId: 'owner', title: 'Checkout', targetDir: process.cwd(), source: 'live' });
  const handle = vi.fn();
  registerWalkthroughHandlers({ ipc: { handle }, manager, hasSession: id => id === 'owner' || id === 'other' });
  const invoke = async (channel: string, ...args: unknown[]) => {
    const entry = handle.mock.calls.find(([name]) => name === channel);
    if (!entry) throw new Error('Missing handler ' + channel);
    return entry[1]({}, ...args);
  };
  return { manager, record, invoke };
}

it('rejects unknown sessions and prevents a change to another session’s walkthrough', async () => {
  const { manager, record, invoke } = setup();
  await expect(invoke('walkthrough:list', 'missing')).rejects.toThrow(/session/i);
  await expect(invoke('walkthrough:setStatus', 'missing', record.id, 'paused')).rejects.toThrow(/session/i);
  expect(await invoke('walkthrough:list', 'other')).toEqual([]);
  await expect(invoke('walkthrough:get', 'other', record.id)).rejects.toThrow(/session/i);
  await expect(invoke('walkthrough:setLayout', 'owner', record.id, 'unknown')).rejects.toThrow(/layout/i);
  await expect(invoke('walkthrough:setStatus', 'owner', record.id, 'unknown')).rejects.toThrow(/status/i);
  expect(manager.get(record.id)?.status).toBe('running');
});

it('lists, changes and reads the owner’s walkthrough', async () => {
  const { record, invoke } = setup();
  expect(await invoke('walkthrough:list', 'owner')).toEqual([record]);
  await invoke('walkthrough:setLayout', 'owner', record.id, 'slides');
  await invoke('walkthrough:setStatus', 'owner', record.id, 'paused');
  expect(await invoke('walkthrough:get', 'owner', record.id)).toMatchObject({ layout: 'slides', status: 'paused' });
});

it('serves only a frame belonging to the selected session and walkthrough', async () => {
  const { manager, record, invoke } = setup();
  const lookup = vi.spyOn(manager, 'getFrame').mockReturnValue(undefined);
  await expect(invoke('walkthrough:frame', 'other', record.id, 'f')).rejects.toThrow(/session/i);
  expect(lookup).not.toHaveBeenCalled();
  await expect(invoke('walkthrough:frame', 'owner', record.id, 'f')).rejects.toThrow(/unknown frame/i);
  expect(lookup).toHaveBeenCalledWith(record.id, 'f');
});

it('accepts only published steps from the owning session', async () => {
  const { record, manager, invoke } = setup();
  const seek = (owner: string, id: string) => invoke('walkthrough:setViewedStep', owner, record.id, id);
  const step = manager.addStep(record.id, { label: 'A', path: '', intent: '' });
  await expect(seek('other', step.id)).rejects.toThrow(/session/);
  await expect(seek('owner', 'missing')).rejects.toThrow(/step/);
  await seek('owner', step.id);
  expect(manager.getActive()?.userViewedStepId).toBe(step.id);
});

it('requires a string step ID or null for jump to live', async () => {
  const { record, manager, invoke } = setup();
  const first = manager.addStep(record.id, { label: 'A', path: '', intent: '' });
  const last = manager.addStep(record.id, { label: 'B', path: '', intent: '' });
  const seek = (value: unknown) => invoke('walkthrough:setViewedStep', 'owner', record.id, value);
  await seek(first.id);
  for (const invalid of [undefined, 1, false, {}, [last.id]]) {
    await expect(seek(invalid)).rejects.toThrow(/Invalid walkthrough step ID/);
  }
  expect(manager.getActive()?.userViewedStepId).toBe(first.id);
  await seek(null);
  expect(manager.getActive()?.userViewedStepId).toBe(last.id);
});
