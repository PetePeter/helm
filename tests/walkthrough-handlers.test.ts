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
