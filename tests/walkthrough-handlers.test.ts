import { scheduleSessionReloadPrompt } from '../src/session/session-reload-prompt.js';
import { deliverPromptSequenceToSession } from '../src/session/sequence-delivery.js';
import { promptSubmitSignal } from '../src/session/prompt-submit-signal.js';
import { PtyManager } from '../src/session/pty-manager.js';
import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { bindWalkthroughIssues } from '../src/session/walkthrough-issues.js';
import type { ProfileRuntime } from '../src/session/profile-runtime.js';
import { registerWalkthroughHandlers } from '../src/electron/ipc/walkthrough-handlers.js';
import { WalkthroughManager } from '../src/session/walkthrough-manager.js';

function setup() {
  const save = vi.fn();
  const manager = new WalkthroughManager({ load: () => [], save });
  const record = manager.start({ sessionId: 'owner', title: 'Checkout', targetDir: process.cwd(), source: 'live' });
  const handle = vi.fn();
  const send = vi.fn(async () => ({ deliveryStatus: 'confirmed' }));
  const planManager = { createWithType: vi.fn(() => ({ id: 'uuid', humanId: 'P-42' })), hardDeleteForRollback: vi.fn() };
  const planAttachmentManager = { add: vi.fn(() => ({ id: 'attachment' })), delete: vi.fn() };
  const flatten = vi.fn(async () => Buffer.from('png'));
  registerWalkthroughHandlers({ send, flatten, owner: () => ({ planManager, planAttachmentManager }), ipc: { handle }, manager, hasSession: id => id === 'owner' || id === 'other' });
  const invoke = async (channel: string, ...args: unknown[]) => {
    const entry = handle.mock.calls.find(([name]) => name === channel);
    if (!entry) throw new Error('Missing handler ' + channel);
    return entry[1]({}, ...args);
  };
  return { save, planManager, planAttachmentManager, flatten, send, manager, record, invoke };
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
  await expect(submit('verdict', 'fail', 'other')).rejects.toThrow(/session/);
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
  await expect(submit('verdict', 'pass')).rejects.toThrow(/ended/);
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

function issueSetup() {
  const env = setup();
  const { manager, record } = env;
  vi.spyOn(manager, 'getFrame').mockReturnValue({ path: 'stored.png', mime: 'image/png' });
  const step = manager.addStep(record.id, { label: 'Cart', path: '/buy', intent: 'Pay', note: 'Blank', frameAttachmentId: 'f' });
  manager.freeze(record.id, step.id, 'f');
  manager.ink(record.id, step.id, 'f', { tool: 'pen', points: [{ x: 1, y: 2 }] }, '#112233');
  const file = (session = 'owner', frame = 'f', title = 'Broken') =>
    env.invoke('walkthrough:fileIssue', session, record.id, step.id, frame, title, 'Missing button');
  return { ...env, file, step };
}

function trackedIssue(active = true, readyIds: string[] = []) {
  const env = issueSetup();
  const events = new EventEmitter();
  const plan = { id: 'uuid', humanId: 'P-42', projectId: 'project', dirPath: env.record.targetDir, status: 'planning' };
  const transition = (status: string) => {
    events.emit('plan:state', { planId: plan.id, to: status });
    plan.status = status;
  };
  env.planManager.createWithType.mockImplementation(() => {
    transition('planning');
    transition('ready');
    return plan;
  });
  const notify = vi.fn(async (_id: string, _text: string) => ({}));
  const factory = { id: 'factory', paused: false };
  const factories = new EventEmitter();
  const sessions = new EventEmitter();
  const plans = readyIds.length
    ? readyIds.map(id => ({ ...plan, id, humanId: id, status: 'ready' }))
    : [plan];
  const intake = vi.fn(() => plans);
  const managers = ['other', 'paused', 'factory'].map(factoryId =>
    ({ id: factoryId + '-manager', factoryId, factoryRoleId: 'factory-manager', cliType: 'codex' }));
  const runtime = {
    planManager: Object.assign(events, { getItem: (id: string) => plans.find(item => item.id === id) ?? null,
      getStartableForDirectory: intake }),
    projectStore: { getById: () => ({ canonicalPath: env.record.targetDir }) },
    factoryManager: Object.assign(factories, { list: (id: string) => id === 'project' ? [{ id: 'paused', paused: true }, factory] : [] }),
    sessionManager: Object.assign(sessions, {
      getSession: (id: string) => managers.find(session => session.id === id),
      getAllSessions: () => active ? managers : [],
    }),
  } as unknown as ProfileRuntime;
  const manager = readyIds.length ? new WalkthroughManager({
    load: () => readyIds.map((planId, index) => ({
      ...env.manager.getActive()!,
      id: 'walkthrough-' + planId,
      status: index === 0 ? 'running' as const : 'ended' as const,
      issues: [{ planId, stepId: env.step.id, status: 'no factory' as const }],
    })),
    save: env.save,
  }) : env.manager;
  const cleanup = bindWalkthroughIssues(manager, runtime, notify);
  const startManager = () => {
    active = true;
    sessions.emit('session:added', { factoryRoleId: 'factory-manager' });
  };
  return { ...env, runtime, manager, transition, notify, cleanup, events, plan, factory, factories, intake, startManager, status: () => manager.getActive()?.issues?.[0].status };
}

it('alerts only the active project manager after filing and follows the plan through completion', async () => {
  const { file, status, transition, events, notify, cleanup } = trackedIssue();
  await file();
  expect(status()).toBe('planned');
  expect(notify).toHaveBeenCalledExactlyOnceWith('factory-manager', expect.stringContaining('P-42'));
  events.emit('plan:state', { planId: 'other', to: 'done' });
  transition('ready');
  await Promise.resolve();
  expect(notify).toHaveBeenCalledTimes(1);
  for (const [state, expected] of [['coding', 'building'], ['review', 'building'], ['done', 'fixed']]) {
    transition(state);
    await Promise.resolve();
    expect(status()).toBe(expected);
  }
  cleanup();
  expect(events.listenerCount('plan:state')).toBe(0);
});

it('keeps a ready issue visible without an active manager', async () => {
  const { file, status, notify } = trackedIssue(false);
  await file();
  expect(status()).toBe('no factory');
  expect(notify).not.toHaveBeenCalled();
});

it.each([
  { ids: ['P-0006', 'P-0004', 'P-0005', 'P-0002', 'P-0003'] },
  { ids: ['P-0006'] },
])('notifies the starting manager once per ready walkthrough issue in $ids', async ({ ids }) => {
  const { manager, notify, factories, startManager, cleanup } = trackedIssue(false, ids);
  await Promise.resolve();
  expect(notify).not.toHaveBeenCalled();

  startManager();
  await Promise.resolve();
  expect(notify.mock.calls).toEqual(ids.map(id => [
    'factory-manager', expect.stringContaining('Walkthrough issue ' + id + ' '),
  ]));
  expect(manager.list().map(record => record.issues?.[0].status)).toEqual(ids.map(() => 'planned'));

  for (let i = 0; i < 2; i++) {
    factories.emit('changed');
    await Promise.resolve();
  }
  expect(notify).toHaveBeenCalledTimes(ids.length);
  cleanup();
});

it('alerts a newly started manager and refreshes on factory unpause without a plan transition', async () => {
  const { file, status, notify, factory, factories, startManager, cleanup } = trackedIssue(false);
  await file();
  factories.emit('changed');
  await Promise.resolve();
  expect(status()).toBe('no factory');
  startManager();
  await Promise.resolve();
  expect(status()).toBe('planned');
  expect(notify).toHaveBeenCalledTimes(1);
  factory.paused = true;
  factories.emit('changed');
  await Promise.resolve();
  expect(status()).toBe('no factory');
  factory.paused = false;
  factories.emit('changed');
  await Promise.resolve();
  expect(status()).toBe('planned');
  expect(notify).toHaveBeenCalledTimes(2);
  cleanup();
  expect(factories.listenerCount('changed')).toBe(0);
});

it('does not claim a worktree issue is planned when missing from the canonical project intake', async () => {
  const { file, status, notify, intake, plan, record } = trackedIssue();
  plan.dirPath = record.targetDir + '/worktree';
  intake.mockReturnValue([]);
  await file();
  expect(intake).toHaveBeenCalledWith(record.targetDir);
  expect(status()).toBe('no factory');
  expect(notify).not.toHaveBeenCalled();
});

it('never dispatches a rolled back filing', async () => {
  const { file, save, notify } = trackedIssue();
  save.mockImplementationOnce(() => { throw new Error('disk full'); });
  await expect(file()).rejects.toThrow('disk full');
  expect(notify).not.toHaveBeenCalled();
});

it('files stored annotated evidence in the target project and notifies the presenter', async () => {
  const { file, step, manager, record, flatten, planManager, planAttachmentManager, send } = issueSetup();
  await expect(file('missing')).rejects.toThrow(/session/);
  await expect(file('other')).rejects.toThrow(/session/);
  await expect(file('owner', 'wrong')).rejects.toThrow(/frame/);
  await expect(file('owner', 'f', ' ')).rejects.toThrow(/title/);
  expect(flatten).not.toHaveBeenCalled();
  await file();
  expect(flatten).toHaveBeenCalledWith(expect.objectContaining({ path: 'stored.png' }), manager.getActive()!.annotations![0]);
  expect(planManager.createWithType).toHaveBeenCalledExactlyOnceWith(record.targetDir, 'Broken', expect.any(String), 'bug');
  for (const text of ['Cart', '/buy', 'Pay', 'Blank', 'fail', 'Missing button']) {
    expect(planManager.createWithType.mock.calls[0][2]).toContain(text);
  }
  expect(planAttachmentManager.add).toHaveBeenCalledWith('uuid', {
    filename: 'walkthrough.png', content: Buffer.from('png'), contentType: 'image/png',
  });
  expect(manager.getActive()).toMatchObject({ status: 'running', steps: [{ outcome: 'fail' }],
    issues: [{ stepId: step.id, planId: 'uuid', status: 'investigating' }] });
  expect(send).toHaveBeenCalledWith('owner', expect.stringContaining('P-42'), expect.anything());
});

it('notifies an input waiter once and rejects ended reviews', async () => {
  const { manager, record, file, send, planManager } = issueSetup();
  const input = manager.waitInput(record.id);
  await expect(file()).resolves.toBe(true);
  await expect(input).resolves.toMatchObject({ kind: 'comment', text: expect.stringContaining('P-42') });
  expect(send).not.toHaveBeenCalled();
  manager.end(record.id);
  await expect(file()).rejects.toThrow(/ended/);
  expect(planManager.createWithType).toHaveBeenCalledTimes(1);
});

it('keeps the frozen step and rolls back the plan and attachment when saving the issue fails', async () => {
  const { manager, file, save, planManager, planAttachmentManager, send } = issueSetup();
  const before = manager.getActive();
  save.mockImplementationOnce(() => { throw new Error('save failed'); });
  await expect(file()).rejects.toThrow('save failed');
  expect(manager.getActive()).toEqual(before);
  expect(planAttachmentManager.delete).toHaveBeenCalledWith('uuid', 'attachment');
  expect(planManager.hardDeleteForRollback).toHaveBeenCalledWith('uuid');
  expect(send).not.toHaveBeenCalled();
  await expect(file()).resolves.toBe(true);
  expect(manager.getActive()?.issues).toHaveLength(1);
});

it('keeps the committed plan if a change listener throws after saving', async () => {
  const { manager, file, planManager, planAttachmentManager } = issueSetup();
  manager.once('walkthrough:changed', () => { throw new Error('listener failed'); });
  await expect(file()).resolves.toBe(true);
  expect(manager.getActive()?.issues).toHaveLength(1);
  expect(planAttachmentManager.delete).not.toHaveBeenCalled();
  expect(planManager.hardDeleteForRollback).not.toHaveBeenCalled();
});

it('rejects stale ink and rolls back attachment failures without failing the step', async () => {
  const { file, manager, record, step, planManager, planAttachmentManager, send } = issueSetup();
  const pending = file();
  manager.ink(record.id, step.id, 'f', { tool: 'pen', points: [{ x: 4, y: 5 }] }, '#112233');
  await expect(pending).rejects.toThrow(/changed/);
  expect(planManager.createWithType).not.toHaveBeenCalled();
  planAttachmentManager.add.mockImplementationOnce(() => { throw new Error('disk'); });
  await expect(file()).rejects.toThrow('disk');
  expect(planManager.hardDeleteForRollback).toHaveBeenCalledWith('uuid');
  expect(manager.getActive()!.steps[0].outcome).toBe('pending');
  expect(send).not.toHaveBeenCalled();
});

it.each(['wait', 'queue'])('files a %s case with immutable ink and clears only local strokes', async mode => {
  const { manager, record, step, invoke, send, planAttachmentManager } = issueSetup();
  manager.ink(record.id, step.id, 'f', { tool: 'pen', points: [{ x: 5, y: 6 }] }, '#112233', { author: 'phone' });
  await invoke('walkthrough:fileIssue', 'owner', record.id, step.id, 'f', 'Problem', 'Problem details', mode);
  const active = manager.getActive()!;
  expect(active.status).toBe(mode === 'wait' ? 'paused' : 'running');
  expect(active.steps[1]).toMatchObject({ parentStepId: step.id, caseMode: mode });
  expect(active.interjections?.at(-1)).toMatchObject({ kind: 'case', mode, caseStepId: active.steps[1].id });
  expect(send).toHaveBeenCalled();
  manager.setViewedStep(record.id, step.id);
  expect(manager.getActive()?.frozen).toBeFalsy();
  await invoke('walkthrough:ink', 'owner', record.id, step.id, 'f', 'clear');
  expect(manager.getActive()?.annotations?.[0].strokes.map(s => s.author)).toEqual(['phone']);
  expect(planAttachmentManager.add).toHaveBeenCalledTimes(1);
});

it('authorizes immediate Fix now replay during doodle pause without advancing the walkthrough', async () => {
  const { manager, record, step, invoke } = issueSetup();
  await invoke('walkthrough:interject', 'owner', record.id, step.id, 'pause', '');
  manager.ink(record.id, step.id, 'f', { tool: 'pen', points: [{ x: 5, y: 6 }] }, '#112233');
  const input = manager.waitInput(record.id);
  await invoke('walkthrough:fileIssue', 'owner', record.id, step.id, 'f', 'Problem', 'Details', 'wait');
  const caseId = manager.getActive()!.issues![0].caseStepId!;
  await expect(input).resolves.toMatchObject({
    kind: 'case', mode: 'wait', caseStepId: caseId, text: expect.stringMatching(/re-demo this case now.*without waiting for Resume/i),
  });
  expect(() => manager.setStatus(record.id, 'running')).toThrow(/case/);
  manager.updateStep(record.id, caseId, { seeding: false });
  manager.updateStep(record.id, caseId, { outcome: 'pass' });
  expect(manager.getActive()?.status).toBe('paused');
  manager.setStatus(record.id, 'running');
  expect(manager.getActive()?.status).toBe('running');
});

it('keeps Fix now paused when an earlier auto-pause notification fails late', async () => {
  const { manager, record, step, invoke, send } = issueSetup();
  let fail!: (err: Error) => void;
  send.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  const pending = invoke('walkthrough:interject', 'owner', record.id, step.id, 'pause', '');
  await invoke('walkthrough:fileIssue', 'owner', record.id, step.id, 'f', 'Problem', 'Problem details', 'wait');
  fail(new Error('offline'));
  await expect(pending).rejects.toThrow('offline');
  expect(manager.getActive()?.status).toBe('paused');
  expect(() => manager.setStatus(record.id, 'running')).toThrow(/case/);
  expect(() => manager.end(record.id)).toThrow(/case/);
  const next = { label: 'Next', path: '', intent: '' };
  expect(() => manager.addStep(record.id, next)).toThrow(/case/);
  const caseId = manager.getActive()!.issues![0].caseStepId!;
  manager.updateStep(record.id, caseId, { outcome: 'pass' });
  expect(manager.addStep(record.id, next).label).toBe('Next');
});

it('retains the saved reviewer verdict on presenter delivery failure', async () => {
  const { manager, invoke, record, step, send } = issueSetup();
  send.mockResolvedValueOnce({ deliveryStatus: 'retry_failed' });
  await expect(invoke('walkthrough:interject', 'owner', record.id, step.id, 'verdict', 'pass')).rejects.toThrow(/delivery/);
  expect(manager.getActive()?.steps[0].verdict).toBe('pass');
});

it.each([false, true])('holds intake behind cold Codex role submission and rechecks pause (%s)', async paused => {
  vi.useFakeTimers();
  const ids = ['P-0001', 'P-0002', 'P-0003'];
  const { runtime, notify, factory, factories, startManager, cleanup } = trackedIssue(false, ids);
  const sessionId = 'factory-manager';
  const writes: string[] = [];
  const ptyManager = new PtyManager();
  ptyManager.adopt(sessionId, {
    pid: 1, onData() {}, onExit() {}, resize() {}, kill() {},
    write(data) { writes.push(data); },
  }, { cols: 120, rows: 30 });
  const cfg = { provider: 'codex', submitSuffix: '\r' } as const;
  const configLoader = { getCliTypeEntry: () => cfg } as any;
  const delivery = { sessionId, ptyManager, sessionManager: runtime.sessionManager, configLoader };
  try {
    notify.mockImplementation(async (_, text) => {
      await deliverPromptSequenceToSession({ ...delivery, text });
      return {};
    });
    startManager();
    scheduleSessionReloadPrompt({ ...delivery, cfg: cfg as any, factoryRole: true,
      cliSessionName: 'cold', isResume: false, contextText: 'role instructions', fallbackCompleteDelayMs: 1500 });
    await vi.advanceTimersByTimeAsync(1400);
    expect(writes).toEqual([]);
    factory.paused = paused;
    factories.emit('changed');
    await vi.advanceTimersByTimeAsync(900);
    expect(writes).toEqual(['role instructions', '\r']);
    promptSubmitSignal.record(sessionId, Date.now());
    await vi.runAllTimersAsync();
    if (paused) {
      expect(notify).not.toHaveBeenCalled();
      factory.paused = false;
      factories.emit('changed');
      await vi.advanceTimersByTimeAsync(2000);
    }
    expect(writes).toEqual(['role instructions', '\r', ...ids.flatMap(id =>
      [expect.stringContaining('Walkthrough issue ' + id + ' '), '\r'])]);
  } finally {
    cleanup();
    promptSubmitSignal.forget(sessionId);
    vi.useRealTimers();
  }
});
