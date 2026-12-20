import { expect, it, vi } from 'vitest';
import { registerWalkthroughHandlers } from '../src/electron/ipc/walkthrough-handlers.js';
import { WalkthroughManager } from '../src/session/walkthrough-manager.js';

function setup() {
  const manager = new WalkthroughManager({ load: () => [], save: () => {} });
  const record = manager.start({ sessionId: 'owner', title: 'Checkout', targetDir: process.cwd(), source: 'live' });
  const handle = vi.fn();
  const send = vi.fn(async () => ({ deliveryStatus: 'confirmed' }));
  registerWalkthroughHandlers({ send, ipc: { handle }, manager, hasSession: id => id === 'owner' || id === 'other' });
  const invoke = async (channel: string, ...args: unknown[]) => {
    const entry = handle.mock.calls.find(([name]) => name === channel);
    if (!entry) throw new Error('Missing handler ' + channel);
    return entry[1]({}, ...args);
  };
  return { send, manager, record, invoke };
}

it('accepts only a current chip from the owner and routes it exclusively to wait_input', async () => {
  const { manager, record, invoke, send } = setup();
  const { questionId } = manager.ask(record.id, 'Continue?', ['Yes', 'No']);
  const answer = (session: string, id: string, value: string) => invoke('walkthrough:answer', session, record.id, id, value);
  await expect(answer('other', questionId, 'Yes')).rejects.toThrow(/session/);
  await expect(answer('owner', 'old', 'Yes')).rejects.toThrow(/question/);
  await expect(answer('owner', questionId, 'Maybe')).rejects.toThrow(/option/);
  const waiting = manager.waitInput(record.id, 1000);
  await answer('owner', questionId, 'Yes');
  await expect(waiting).resolves.toMatchObject({ kind: 'answer', questionId, text: 'Yes' });
  await expect(answer('owner', questionId, 'Yes')).rejects.toThrow(/question/);
  expect(send).not.toHaveBeenCalled();
  expect(manager.getActive()?.pendingQuestion).toBeUndefined();
});

it('records and delivers once to the owner, including a previously viewed step', async () => {
  const { send, manager, record, invoke } = setup();
  const step = manager.addStep(record.id, { label: 'A', path: '', intent: '' });
  manager.addStep(record.id, { label: 'B', path: '', intent: '' });
  const submit = (kind: string, text = '', owner = 'owner') =>
    invoke('walkthrough:interject', owner, record.id, step.id, kind, text);
  await expect(submit('pause', '', 'other')).rejects.toThrow(/session/);
  await expect(submit('comment', ' ')).rejects.toThrow();
  await expect(submit('bad')).rejects.toThrow();
  await expect(submit('comment', 'stale')).rejects.toThrow(/viewed/);
  await expect(invoke('walkthrough:interject', 'owner', record.id, null, 'pause', '')).rejects.toThrow(/viewed/);
  manager.setViewedStep(record.id, step.id);
  await expect(submit('comment', 'x'.repeat(4001))).rejects.toThrow(/4000/);
  await submit('comment', '100 patients');
  expect(send).toHaveBeenCalledExactlyOnceWith('owner', '100 patients', {
    source: 'desktop', walkthrough: { walkthroughId: record.id, stepId: step.id, kind: 'comment' },
  });
  expect(manager.get(record.id)?.interjections).toEqual([
    { kind: 'comment', stepId: step.id, text: '100 patients', delivered: true, at: expect.any(Number) },
  ]);
  await submit('pause');
  expect(manager.get(record.id)?.status).toBe('paused');
  await expect(submit('pause')).rejects.toThrow();
  await submit('resume');
  expect(manager.get(record.id)?.status).toBe('running');
  manager.end(record.id);
  await expect(submit('comment', 'late')).rejects.toThrow(/ended/);
  expect(send).toHaveBeenCalledTimes(3);
});

it('restores status after failed delivery and prevents overlapping control requests', async () => {
  const { send, manager, record, invoke } = setup();
  const control = (kind: string) => invoke('walkthrough:interject', 'owner', record.id, null, kind, '');
  let fail!: (error: Error) => void;
  send.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  const pending = control('pause');
  const blocked = control('resume').catch(error => error);
  fail(new Error('offline'));
  await expect(pending).rejects.toThrow('offline');
  expect(await blocked).toBeInstanceOf(Error);
  expect(manager.get(record.id)?.status).toBe('running');
  expect(manager.get(record.id)?.interjections?.[0]).toMatchObject({ failed: true });
  await expect(control('resume')).rejects.toThrow();
  await control('pause');
  manager.followUser(record.id, true);
  send.mockResolvedValueOnce({ deliveryStatus: 'retry_failed' });
  await expect(control('resume')).rejects.toThrow();
  expect(manager.get(record.id)).toMatchObject({ status: 'paused', followingUser: true });
});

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
  manager.end(record.id);
  await expect(invoke('walkthrough:setViewedStep', 'other', record.id, first.id)).rejects.toThrow(/session/i);
  await seek(first.id);
  expect(manager.get(record.id)).toMatchObject({ status: 'ended', userViewedStepId: first.id });
  await expect(invoke('walkthrough:setStatus', 'owner', record.id, 'paused')).rejects.toThrow(/ended/);
});

it('delivers the selected mode and generated child ID to the owner', async () => {
  const { manager, record, invoke, send } = setup();
  const parent = manager.addStep(record.id, { label: 'A', path: '', intent: '' });
  await invoke('walkthrough:interject', 'owner', record.id, parent.id, 'case', '100 patients', 'queue');
  expect(send).toHaveBeenCalledWith('owner', '100 patients', { source: 'desktop', walkthrough: {
    walkthroughId: record.id, stepId: parent.id, kind: 'case', mode: 'queue', caseStepId: manager.getActive()!.steps[1].id,
  } });
});

it('restricts freeze and ink to the owner and rejects invalid strokes', async () => {
  const { manager, record, invoke } = setup();
  vi.spyOn(manager, 'getFrame').mockReturnValue({ path: 'frame.png', mime: 'image/png' });
  const step = manager.addStep(record.id, { label: 'A', path: '', intent: '', frameAttachmentId: 'f' });
  const args = [record.id, step.id, 'f'];
  for (const channel of ['walkthrough:freeze', 'walkthrough:ink']) {
    await expect(invoke(channel, 'other', ...args)).rejects.toThrow(/session/);
  }
  await invoke('walkthrough:freeze', 'owner', ...args);
  await expect(invoke('walkthrough:ink', 'owner', ...args, { tool: 'pen', points: [] }, '#112233')).rejects.toThrow(/ink/);
  await invoke('walkthrough:ink', 'owner', ...args, { tool: 'pen', points: [{ x: 1, y: 2 }] }, '#112233');
  expect(manager.getActive()?.annotations?.[0].strokes).toHaveLength(1);
});
