import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { control, mirror, type MobileWalkthrough } from '../src/mobile/mobile-walkthrough';
import { decodeRecord, MAX_ENVELOPE_BYTES } from '../src/mobile/mobile-envelope';
import { WalkthroughManager } from '../src/session/walkthrough-manager';
import { createWalkthroughStore } from '../src/session/walkthrough-persistence';

let dir: string;
let id: string;
let stepId: string;
let deps: MobileWalkthrough;
const step = { label: 'Preview', path: 'Cart', intent: 'Review' };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'walkthrough-remote-'));
  const manager = new WalkthroughManager(createWalkthroughStore(dir));
  id = manager.start({ title: 'Trial', source: 'live', sessionId: 'owner', targetDir: dir }).id;
  stepId = manager.addStep(id, step).id;
  deps = { manager, send: vi.fn(), image: vi.fn() };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('selects a mirrored step by id only from the current view', async () => {
  const second = deps.manager.addStep(id, { ...step, label: 'Payment' }).id;
  const record = deps.manager.setViewedStep(id, stepId);
  expect(decodeRecord(mirror(record, deps))).toMatchObject({ steps: [
    { id: stepId, label: 'Preview', outcome: 'pending' }, { id: second, label: 'Payment' },
  ] });
  const select = { v: 1, t: 'walkthrough_command', walkthroughId: id, stepId, action: 'select', targetId: second } as const;
  const decode = (targetId: unknown) => decodeRecord(Buffer.from(JSON.stringify({ ...select, targetId })));
  expect(decode(second)).toEqual(select);
  expect(decode(12)).toBeNull();
  expect(decode('')).toBeNull();
  await control(record, { ...select, targetId: 'missing' }, 'phone', deps);
  await control(record, { ...select, stepId: second }, 'phone', deps);
  expect(deps.manager.get(id)?.userViewedStepId).toBe(stepId);
  await control(record, select, 'phone', deps);
  expect(deps.manager.get(id)?.userViewedStepId).toBe(second);
});

it('bounds review fields without exposing the question step', () => {
  const record = deps.manager.get(id)!;
  const long = 'x'.repeat(1024);
  record.pendingQuestion = { id: 'q', question: long, stepId: 'private', options: Array.from({ length: 10 }, (_, i) => i + long) };
  record.issues = [{ stepId, planId: 'fixed', status: 'fixed' }];
  record.steps.push({ ...record.steps[0], id: long, index: 2, recapOf: stepId });
  const state = decodeRecord(mirror(record, deps));
  if (state?.t !== 'walkthrough_state') throw Error('missing view');
  expect(state.reviewActions).toBe(true);
  expect(state.question).toEqual({ id: 'q', question: long.slice(0, 512),
    options: record.pendingQuestion.options.slice(0, 8).map(option => option.slice(0, 160)) });
  expect(state.recap?.after).toHaveLength(160);
});

it('answers a bounded label with the original option and refuses ambiguous prefixes', async () => {
  const option = 'x'.repeat(200);
  const { questionId } = deps.manager.ask(id, 'Choose', [option, 'Other']);
  const command = { v: 1, t: 'walkthrough_command', walkthroughId: id, stepId,
    action: 'answer', questionId, text: option.slice(0, 160) } as const;
  const record = deps.manager.get(id)!;
  const answer = vi.spyOn(deps.manager, 'answer');
  await control({ ...record, pendingQuestion: { ...record.pendingQuestion!, options: [option, option + '2'] } }, command, 'phone', deps);
  expect(answer).not.toHaveBeenCalled();
  await control(record, command, 'phone', deps);
  expect(answer).toHaveBeenCalledWith(id, questionId, option);
});

it('requires a nonempty string step for skip', () => {
  for (const invalid of [null, 5, {}, '', ' ']) {
    expect(decodeRecord(Buffer.from(JSON.stringify({ v: 1, t: 'walkthrough_command', walkthroughId: id,
      stepId: invalid, action: 'skip' })))).toBeNull();
  }
});

it('routes pending questions, frame selection and recap decisions to the manager', async () => {
  const { manager } = deps;
  const { questionId } = manager.ask(id, 'Continue?', ['Yes', 'No']);
  const record = manager.get(id)!;
  record.steps[0].frames = [{ frameId: 'f' }];
  record.issues = [{ stepId, planId: 'fixed', status: 'fixed' }];
  expect(decodeRecord(mirror(record, deps))).toMatchObject({
    question: { id: questionId }, frames: [{ frameId: 'f' }], recap: { canSkip: true },
  });
  const frame = vi.spyOn(manager, 'selectFrame').mockImplementation(() => {});
  const skip = vi.spyOn(manager, 'skipRecap').mockReturnValue(record);
  const target = { v: 1, t: 'walkthrough_command', walkthroughId: id, stepId } as const;
  for (const payload of [{ action: 'answer', questionId, text: 'Yes' }, { action: 'frame', frameId: 'f' }, { action: 'skip' }]) {
    const command = decodeRecord(Buffer.from(JSON.stringify({ ...target, ...payload })));
    if (command?.t !== 'walkthrough_command' || command.action === 'comment') throw Error('invalid command');
    await control(record, command, 'phone', deps);
  }
  expect(manager.get(id)?.pendingQuestion).toBeUndefined();
  expect(frame).toHaveBeenCalledWith(id, stepId, 'f');
  expect(skip).toHaveBeenCalledWith(id, stepId);
});

it('mirrors only viewed step links and note through layout changes', () => {
  const record = deps.manager.get(id)!;
  record.steps[0].note = 'Check totals';
  record.issues = [
    { stepId, planId: 'one', humanId: 'P-0006', status: 'planned', detail: 'private' },
    { stepId: 'other', planId: 'hidden', status: 'blocked' },
    { stepId, planId: 'two', humanId: 'P-0007', status: 'fixed', author: 'agent' },
  ];
  for (const layout of ['frame', 'sidebar', 'slides'] as const) {
    record.layout = layout;
    const state = decodeRecord(mirror(record, deps));
    expect(state).toMatchObject({ layout, note: 'Check totals', issues: [
      { planId: 'one', label: 'P-0006 · planned · User' },
      { planId: 'two', label: 'P-0007 · fixed · Agent' },
    ] });
    expect(JSON.stringify(state)).not.toContain('private');
  }
});

it('bounds oversized presenter notes and issue labels without changing plan targets', () => {
  const record = deps.manager.get(id)!;
  record.steps[0].note = 'n'.repeat(MAX_ENVELOPE_BYTES);
  record.issues = [{ stepId, planId: 'target', humanId: 'x'.repeat(600), status: 'planned' }];
  const payload = mirror(record, deps);
  expect(payload.length).toBeLessThan(MAX_ENVELOPE_BYTES);
  expect(decodeRecord(payload)).toMatchObject({
    note: 'n'.repeat(4000), issues: [{ planId: 'target', label: 'x'.repeat(512) }],
  });
});

it('keeps the bounded description independent of narration', () => {
  const record = deps.manager.get(id)!;
  expect(decodeRecord(mirror(record, deps))).toMatchObject({ description: 'Cart\n\nReview' });
  record.steps[0].description = 'x'.repeat(2100);
  record.steps[0].captions = ['Speaking'];
  expect(decodeRecord(mirror(record, deps))).toMatchObject({ label: 'Preview', description: 'x'.repeat(2000), caption: 'Speaking' });
});

it('shrinks a portrait preview and drops oversized ink without losing the frame', async () => {
  const { manager } = deps;
  const frameId = await manager.addFrame(id, 'build/icon.png', 'image/png');
  manager.updateStep(id, stepId, { frameAttachmentId: frameId });
  const record = manager.get(id)!;
  const points = Array.from({ length: 5000 }, () => ({ x: 1000, y: 1200 }));
  record.annotations = [{
    stepId, frameAttachmentId: frameId, color: '#abcd12',
    strokes: Array.from({ length: 6 }, () => ({ tool: 'pen', points })),
  }];
  const image = {
    getSize: () => ({ width: 1200, height: 2400 }), isEmpty: () => false,
    resize: vi.fn().mockReturnThis(),
    toJPEG: vi.fn().mockReturnValueOnce(Buffer.alloc(800000)).mockReturnValue(Buffer.from('jpeg')),
  };
  deps.image = () => image as unknown as Electron.NativeImage;
  const payload = mirror(record, deps);
  expect(payload.length).toBeLessThan(MAX_ENVELOPE_BYTES);
  expect(image.resize.mock.calls).toEqual([[{ height: 1600 }], [{ height: 800 }]]);
  const state = decodeRecord(payload);
  expect(state).toMatchObject({ stepId, attachment: { frameId, width: 1200, height: 2400 } });
  expect(state).not.toHaveProperty('ink');
  expect(record.annotations[0].strokes).toHaveLength(6);
});

it('ignores stale navigation and keeps ended history read-only even for seek', async () => {
  const { manager } = deps;
  const latest = manager.addStep(id, step);
  const back = { v: 1, t: 'walkthrough_command', walkthroughId: id, action: 'back', stepId } as const;
  const seek = vi.spyOn(manager, 'setViewedStep');
  await control(manager.get(id)!, back, 'mobile:test', deps);
  await control(manager.end(id), { ...back, stepId: latest.id }, 'mobile:test', deps);
  expect(seek).not.toHaveBeenCalled();
  expect(manager.get(id)?.userViewedStepId).toBe(latest.id);
  expect(deps.send).not.toHaveBeenCalled();
});

it('seeks independently even while paused following the user and jumps to the live step', async () => {
  const { manager } = deps;
  const latest = manager.addStep(id, step);
  const command = { v: 1, t: 'walkthrough_command', walkthroughId: id, stepId: latest.id } as const;
  await control(manager.get(id)!, { ...command, action: 'pause' }, 'mobile:test',
    { ...deps, send: async () => ({ deliveryStatus: 'confirmed' }) });
  manager.followUser(id, true);
  await control(manager.get(id)!, { ...command, action: 'back' }, 'mobile:test', deps);
  const state = () => decodeRecord(mirror(manager.get(id)!, deps));
  expect(state()).toMatchObject({ index: 1, liveIndex: 2, following: false });
  const jump = { ...command, action: 'jump', stepId } as const;
  expect(decodeRecord(Buffer.from(JSON.stringify(jump)))).toEqual(jump);
  await control(manager.get(id)!, jump, 'mobile:test', deps);
  expect(state()).toMatchObject({ index: 2, liveIndex: 2, following: true });
  manager.addStep(id, step);
  expect(state()).toMatchObject({ index: 3, liveIndex: 3, following: true });
});

it('sends only bounded PNG pixels for content and omits oversized snapshots', () => {
  const record = deps.manager.get(id)!;
  record.steps[0].content = { format: 'html', body: '<b>private markup</b>' };
  const image = {
    getSize: () => ({ width: 1080, height: 1440 }), isEmpty: () => false,
    resize: vi.fn().mockReturnThis(), toPNG: vi.fn().mockReturnValue(Buffer.from('pixels')),
  };
  const render = () => mirror(record, deps, image as unknown as Electron.NativeImage);
  expect(render().toString()).not.toContain('private markup');
  expect(decodeRecord(render())).toMatchObject({ attachment: { mime: 'image/png', base64: 'cGl4ZWxz' } });
  image.toPNG.mockReturnValue(Buffer.alloc(MAX_ENVELOPE_BYTES));
  expect(decodeRecord(render())).not.toHaveProperty('attachment');
  expect(render().length).toBeLessThan(MAX_ENVELOPE_BYTES);
});

it('joins phone batches across desktop edits and limits undo to the authenticated author', async () => {
  const { manager } = deps;
  const frameId = await manager.addFrame(id, 'build/icon.png', 'image/png');
  manager.updateStep(id, stepId, { frameAttachmentId: frameId });
  const target = { v: 1, t: 'walkthrough_command', walkthroughId: id, stepId, frameId } as const;
  const stroke = { tool: 'pen' as const, points: [{ x: 1, y: 2 }], author: 'desktop' };
  const batch = { ...target, action: 'stroke', color: '#123456', stroke, strokeId: 'one', offset: 0 } as const;
  const route = async (command: object, author = 'mobile:a') => {
    const decoded = decodeRecord(Buffer.from(JSON.stringify(command)));
    if (decoded?.t !== 'walkthrough_command' || decoded.action === 'comment') throw Error('invalid command');
    await control(manager.get(id)!, decoded, author, deps);
  };
  await route(batch);
  expect(manager.get(id)?.frozen).toBe(true);
  manager.ink(id, stepId, frameId, { tool: 'pen', points: stroke.points }, batch.color);
  await route({ ...batch, offset: 1 });
  const strokes = () => manager.get(id)!.annotations![0].strokes;
  expect(strokes()).toHaveLength(2);
  expect(strokes()[0]).toMatchObject({ author: 'mobile:a', points: [...stroke.points, ...stroke.points] });
  await expect(route({ ...batch, offset: 1 })).rejects.toThrow();
  await expect(route({ ...batch, stroke: { ...stroke, points: Array(129).fill(stroke.points[0]) } })).rejects.toThrow();
  const undo = { ...target, action: 'undo' };
  await route(undo, 'mobile:b');
  expect(strokes()).toHaveLength(2);
  await route(undo);
  await route(undo);
  expect(strokes()).toEqual([{ tool: 'pen', points: stroke.points }]);
  await route(batch);
  manager.ink(id, stepId, frameId, 'undo');
  expect(strokes().map(s => s.author)).toEqual(['mobile:a']);
});

it.each([undefined, 'wait'] as const)('files the frozen frame with mode %s and sends the presenter the proxy identity', async mode => {
  const { manager } = deps;
  const frameId = await manager.addFrame(id, 'build/icon.png', 'image/png');
  manager.updateStep(id, stepId, { frameAttachmentId: frameId });
  const command = { v: 1, t: 'walkthrough_command', walkthroughId: id, stepId, frameId,
    action: 'issue', mode, title: 'Cart overlaps', text: 'See ink' } as const;
  expect(decodeRecord(Buffer.from(JSON.stringify(command)))).toEqual(command);
  const createWithType = vi.fn().mockReturnValue({ id: 'bug' });
  const add = vi.fn().mockReturnValue({ id: 'png' });
  deps.issues = { flatten: async () => Buffer.from('image'), owner: () => ({
    planManager: { createWithType, delete: vi.fn() }, planAttachmentManager: { add, delete: vi.fn() },
  }) };
  deps.send = vi.fn().mockResolvedValue({ deliveryStatus: 'confirmed' });
  const file = () => control(manager.get(id)!, command, 'mobile:a', deps);
  if (!mode) await expect(file()).rejects.toThrow();
  if (mode) manager.setStatus(id, 'paused');
  manager.freeze(id, stepId, frameId);
  manager.ink(id, stepId, frameId, { tool: 'pen', points: [{ x: 1, y: 1 }] }, '#abc123');
  await file();
  expect(createWithType).toHaveBeenCalledWith(dir, command.title, expect.stringContaining(command.text), 'bug');
  expect(add).toHaveBeenCalledWith('bug', expect.objectContaining({ filename: 'walkthrough.png' }));
  expect(deps.send).toHaveBeenCalledWith('owner', expect.stringContaining('bug'), expect.objectContaining({ senderSessionId: 'mobile:a' }));
  if (!mode) await expect(file()).rejects.toThrow();
  expect(createWithType).toHaveBeenCalledTimes(1);
  if (mode === 'wait') {
    expect(deps.send).toHaveBeenCalledWith('owner', expect.stringMatching(/re-demo this case now.*without waiting for Resume/i),
      expect.objectContaining({ walkthrough: expect.objectContaining({ kind: 'case', mode, caseStepId: expect.any(String) }) }));
  }
});

it('routes proxy verdicts only for the viewed step and mirrors both outcomes', async () => {
  const command = { v: 1, t: 'walkthrough_command', action: 'verdict', walkthroughId: id, stepId, text: 'pass' } as const;
  expect(decodeRecord(Buffer.from(JSON.stringify({ ...command, text: 'pending' })))).toBeNull();
  expect(decodeRecord(Buffer.from(JSON.stringify(command)))).toEqual(command);
  vi.mocked(deps.send).mockResolvedValue({ deliveryStatus: 'confirmed' } as Awaited<ReturnType<typeof deps.send>>);
  await control(deps.manager.getActive()!, command, 'phone', deps);
  expect(decodeRecord(mirror(deps.manager.getActive()!, deps))).toMatchObject({ outcome: 'pending', verdict: 'pass' });
  await control(deps.manager.getActive()!, { ...command, stepId: 'stale' }, 'phone', deps);
  expect(deps.send).toHaveBeenCalledTimes(1);
});
