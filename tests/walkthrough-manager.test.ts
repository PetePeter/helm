import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WalkthroughManager } from '../src/session/walkthrough-manager.js';
import { createWalkthroughStore } from '../src/session/walkthrough-persistence.js';

let dir: string;
let manager: WalkthroughManager;
const reload = () => new WalkthroughManager(createWalkthroughStore(dir));
const start = () => manager.start({ sessionId: 'owner', title: 'Checkout', source: 'live', targetDir: join(dir, 'repo') });
const step = { label: 'Pay', path: 'Cart > Pay', intent: 'Confirm payment' };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'walkthrough-'));
  manager = reload();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it.each(['running', 'paused'] as const)('excludes another presenter while %s across reload', status => {
  const { id } = start();
  manager.setStatus(id, status);
  for (const instance of [manager, reload()]) {
    expect(instance.getActive()).toMatchObject({ id, status });
    expect(() => instance.start({ sessionId: 'other', title: 'Second', source: 'saved', targetDir: dir })).toThrow(/active/);
  }
});

it('persists ordered steps, subcases, verdicts and layout and emits detached snapshots', async () => {
  const changed = vi.fn();
  manager.on('walkthrough:changed', changed);
  const { id } = start();
  const first = manager.addStep(id, step);
  expect(first).toMatchObject({ index: 1, outcome: 'pending' });
  expect(() => manager.addStep(id, { ...step, parentStepId: 'missing' })).toThrow();
  const child = manager.addStep(id, { ...step, label: '1a', parentStepId: first.id });
  const patch = { note: 'ok', outcome: 'pass' as const, frameAttachmentId: await manager.addFrame(id, 'build/icon.png', 'image/png') };
  manager.updateStep(id, child.id, patch);
  manager.setLayout(id, 'slides');
  expect(changed).toHaveBeenCalledTimes(5);
  changed.mock.lastCall![0].steps.length = 0;
  expect(manager.get(id)).toEqual(reload().get(id));
  expect(manager.get(id)).toMatchObject({ layout: 'slides', steps: [first, { ...child, index: 2, parentStepId: first.id, ...patch }] });
});

it('persists only the viewed cursor when reviewing history alongside a fresh walkthrough', () => {
  const { id } = start();
  const first = manager.addStep(id, step);
  const last = manager.addStep(id, step);
  const ended = manager.end(id);
  const fresh = start();
  manager.setViewedStep(id, first.id);
  manager = reload();
  expect(manager.list()).toEqual([fresh, { ...ended, userViewedStepId: first.id }]);
  expect(manager.getActive()).toEqual(fresh);
  expect(() => manager.setViewedStep(id, 'missing')).toThrow(/Unknown walkthrough step/);
  expect(() => manager.setStatus(id, 'paused')).toThrow(/ended/);
  expect(() => manager.freeze(id, first.id, 'f')).toThrow(/ended/);
  expect(() => manager.ink(id, first.id, 'f', 'undo')).toThrow(/ended/);
  expect(() => manager.ink(id, first.id, 'f', { tool: 'pen', points: [{ x: 1, y: 2 }] }, '#ffffff')).toThrow(/ended/);
  expect(() => manager.updateStep(id, first.id, { note: 'edit' })).toThrow(/ended/);
  expect(manager.setViewedStep(id, null).userViewedStepId).toBe(last.id);
});

it('ends only on owner close and permits a new start', () => {
  const { id } = start();
  manager.setStatus(id, 'paused');
  manager.sessionClosed('other');
  expect(manager.getActive()?.id).toBe(id);
  manager.sessionClosed('owner');
  manager = reload();
  expect(manager.getActive()).toBeNull();
  expect(manager.get(id)?.status).toBe('ended');
  start();
  expect(manager.list()).toHaveLength(2);
});

it('ended is terminal even via step updates', () => {
  const { id } = start();
  const item = manager.addStep(id, step);
  manager.end(id);
  expect(() => manager.setStatus(id, 'running')).toThrow();
  expect(() => manager.setLayout(id, 'sidebar')).toThrow();
  expect(() => manager.addStep(id, step)).toThrow();
  expect(() => manager.updateStep(id, item.id, { note: 'late' })).toThrow();
});

it('does not publish a failed write', () => {
  manager = new WalkthroughManager({ frames: createWalkthroughStore(dir).frames, load: () => [], save() { throw new Error('disk'); } });
  expect(start).toThrow('disk');
  expect(manager.getActive()).toBeNull();
});

it.each(['md', 'html'] as const)('stores detached %s content on add and update', format => {
  const { id } = start();
  const content = { format, body: 'first' };
  const added = manager.addStep(id, { ...step, content });
  content.body = 'external';
  expect(manager.get(id)?.steps[0].content?.body).toBe('first');
  const updated = manager.updateStep(id, added.id, { content: { format, body: 'second' } });
  updated.content!.body = 'external';
  expect(manager.get(id)?.steps[0].content).toEqual({ format, body: 'second' });
  expect(reload().get(id)).toEqual(manager.get(id));
});

it('keeps ended frames for replay, rejects cross-links and cleans up on deletion', async () => {
  const { id } = start();
  const frameAttachmentId = await manager.addFrame(id, 'build/icon.png', 'image/png');
  manager.addStep(id, { ...step, frameAttachmentId });
  manager.end(id);
  const current = start();
  const next = manager.addStep(current.id, step);
  expect(() => manager.addStep(current.id, { ...step, frameAttachmentId })).toThrow(/frame/);
  expect(() => manager.updateStep(current.id, next.id, { frameAttachmentId })).toThrow(/frame/);
  manager = reload();
  expect(manager.getFrame(id, frameAttachmentId)).toBeDefined();
  manager.delete(id);
  expect(reload().get(id)).toBeNull();
  expect(createWalkthroughStore(dir).frames.getFrame(id, frameAttachmentId)).toBeUndefined();
  expect(manager.getActive()?.id).toBe(current.id);
});

it('sweeps unknown owners only after a successful walkthrough load', async () => {
  const { id } = start();
  const live = await manager.addFrame(id, 'build/icon.png', 'image/png');
  const frames = createWalkthroughStore(dir).frames;
  const orphan = await frames.addFrame('gone', 'build/icon.png', 'image/png');
  const stale = frames.getFrame('gone', orphan)!.path;
  const kept = frames.getFrame(id, live)!.path;
  reload();
  expect(existsSync(stale)).toBe(false);
  expect(frames.getFrame('gone', orphan)).toBeUndefined();
  writeFileSync(join(dir, 'walkthroughs.json'), '{');
  reload();
  expect(existsSync(kept)).toBe(true);
  rmSync(join(dir, 'walkthroughs.json'));
  reload();
  expect(existsSync(kept)).toBe(false);
});

it.each([{ outcome: 'invalid' }, { content: { format: 'js', body: '' } }, { content: { format: 'md', body: 42 } }, { id: 'swap' }])('rejects malformed step patch %j without publishing', patch => {
  const { id } = start();
  const original = manager.addStep(id, step);
  const changed = vi.fn();
  manager.on('walkthrough:changed', changed);
  expect(() => manager.updateStep(id, original.id, patch as never)).toThrow(/patch/i);
  expect(changed).not.toHaveBeenCalled();
  expect(reload().get(id)?.steps).toEqual([original]);
});

it('pins a seek across advances and limits following to a pause', () => {
  const { id } = start();
  const a = manager.addStep(id, step).id;
  const b = manager.addStep(id, step).id;
  manager.setViewedStep(id, a);
  const c = manager.addStep(id, step).id;
  expect(manager.get(id)).toMatchObject({ liveStepId: c, userViewedStepId: a });
  manager.setStatus(id, 'paused');
  manager.followUser(id, true);
  expect(manager.get(id)?.liveStepId).toBe(a);
  manager.setViewedStep(id, b);
  expect(manager.get(id)?.liveStepId).toBe(b);
  manager.followUser(id, false);
  manager.setViewedStep(id, a);
  expect(manager.get(id)?.liveStepId).toBe(b);
  manager.followUser(id, true);
  manager.setStatus(id, 'running');
  manager.setViewedStep(id, c);
  expect(manager.get(id)?.liveStepId).toBe(a);
});

it.each(['wait', 'queue'] as const)('persists %s cases without advancing until shown', async mode => {
  const { id } = start();
  const parent = manager.addStep(id, step);
  await manager.interject(id, parent.id, 'case', '100 patients', async () => {}, mode);
  manager = reload();
  const child = manager.getActive()!.steps[1];
  expect(child).toMatchObject({ label: '100 patients', intent: parent.intent, parentStepId: parent.id, outcome: 'pending', seeding: true, caseMode: mode });
  const status = mode === 'wait' ? 'paused' : 'running';
  expect(manager.getActive()).toMatchObject({ status, liveStepId: parent.id });
  manager.updateStep(id, child.id, { seeding: false });
  expect(manager.getActive()).toMatchObject({ status, liveStepId: child.id });
  manager.updateStep(id, child.id, { outcome: 'pass' });
  expect(manager.getActive()?.status).toBe('running');
});

it('rolls back failed wait without losing concurrent progress', async () => {
  const { id } = start();
  const parent = manager.addStep(id, step);
  await expect(manager.interject(id, parent.id, 'case', 'More', async () => {
    manager.addStep(id, step);
    throw new Error('offline');
  }, 'wait')).rejects.toThrow('offline');
  expect(manager.getActive()).toMatchObject({ status: 'running', steps: [parent, { index: 2 }], interjections: [{ failed: true }] });
});

it('keeps manual pause when the extra case finishes', async () => {
  const { id } = start();
  const parent = manager.addStep(id, step);
  manager.setStatus(id, 'paused');
  await manager.interject(id, parent.id, 'case', 'More', async () => {}, 'wait');
  expect(() => manager.setStatus(id, 'running')).toThrow(/case/);
  manager.updateStep(id, manager.getActive()!.steps[1].id, { outcome: 'fail' });
  expect(manager.getActive()?.status).toBe('paused');
});

it.each(['wait', 'queue'] as const)('rejects reopening a resolved %s case without affecting pause controls', async mode => {
  const { id } = start();
  const parent = manager.addStep(id, step);
  await manager.interject(id, parent.id, 'case', 'More', async () => {}, mode);
  const child = manager.getActive()!.steps[1];
  manager.updateStep(id, child.id, { outcome: 'pass' });
  expect(() => manager.updateStep(id, child.id, { outcome: 'pending' })).toThrow(/reopen/);
  expect(manager.getActive()).toMatchObject({ status: 'running', steps: [parent, { outcome: 'pass' }] });
  await manager.interject(id, child.id, 'pause', '', async () => {});
  expect(manager.getActive()?.status).toBe('paused');
});

it('pins the viewed frame through advance, reload and undo until explicit navigation', async () => {
  const { id } = start();
  const frameAttachmentId = await manager.addFrame(id, 'build/icon.png', 'image/png');
  const a = manager.addStep(id, { ...step, frameAttachmentId });
  manager.freeze(id, a.id, frameAttachmentId);
  const b = manager.addStep(id, step);
  expect(manager.get(id)).toMatchObject({ frozen: true, userViewedStepId: a.id, liveStepId: b.id });
  manager.setViewedStep(id, null);
  expect(manager.get(id)?.frozen).toBeFalsy();
  manager.setViewedStep(id, a.id);
  manager.freeze(id, a.id, frameAttachmentId);
  const stroke = { tool: 'pen' as const, points: [{ x: 32, y: 44 }] };
  manager.ink(id, a.id, frameAttachmentId, stroke, '#ffaa22');
  manager.ink(id, a.id, frameAttachmentId, { tool: 'box', points: [...stroke.points, { x: 55, y: 90 }] }, '#ffaa22');
  manager = reload();
  manager.ink(id, a.id, frameAttachmentId, 'undo');
  expect(reload().get(id)?.annotations).toEqual([{ stepId: a.id, frameAttachmentId, color: '#ffaa22', strokes: [stroke] }]);
  manager.setViewedStep(id, null);
  expect(() => manager.ink(id, a.id, frameAttachmentId, stroke, '#ffaa22')).toThrow();
});

it('freezes before content capture, stores PNG once and leaves the document intact', async () => {
  const { id } = start();
  const content = { format: 'md' as const, body: 'Plan' };
  const a = manager.addStep(id, { ...step, content });
  const capture = vi.fn(async () => {
    expect(manager.getActive()?.frozen).toBe(true);
    manager.addStep(id, step);
    return readFileSync('build/icon.png');
  });
  const frameId = await manager.captureContent(id, a.id, capture);
  expect(manager.getFrame(id, frameId)?.mime).toBe('image/png');
  expect(reload().get(id)).toMatchObject({ userViewedStepId: a.id, steps: [
    { content, frameAttachmentId: frameId }, { label: step.label },
  ] });
  await expect(manager.captureContent(id, a.id, capture)).rejects.toThrow();
  expect(capture).toHaveBeenCalledTimes(1);
});

it('discards stale content capture after a seek and releases a failed freeze', async () => {
  const { id } = start();
  const b = manager.addStep(id, step);
  const a = manager.addStep(id, { ...step, content: { format: 'html', body: '<b>hi</b>' } });
  await expect(manager.captureContent(id, a.id, async () => { throw new Error('offline'); })).rejects.toThrow('offline');
  expect(manager.getActive()?.frozen).toBeFalsy();
  await expect(manager.captureContent(id, a.id, async () => {
    manager.setViewedStep(id, b.id);
    return readFileSync('build/icon.png');
  })).rejects.toThrow();
  expect(manager.getActive()?.steps[1].frameAttachmentId).toBeUndefined();
});

it('bounds ink points, coordinates and strokes, allowing undo at capacity', async () => {
  const { id } = start();
  const frameAttachmentId = await manager.addFrame(id, 'build/icon.png', 'image/png');
  const a = manager.addStep(id, { ...step, frameAttachmentId });
  manager.freeze(id, a.id, frameAttachmentId);
  const point = { x: 32768, y: 0 };
  const add = (points = [point]) => manager.ink(id, a.id, frameAttachmentId, { tool: 'pen', points }, '#abcdef');
  expect(() => add([{ x: 32769, y: 0 }])).toThrow();
  expect(() => add([{ x: 0, y: 32769 }])).toThrow();
  expect(() => add(Array(5001).fill(point))).toThrow();
  add(Array(5000).fill(point));
  const record = manager.get(id)!;
  const annotation = record.annotations![0];
  annotation.strokes = Array.from({ length: 500 }, () => ({ tool: 'pen', points: [point] }));
  const store = createWalkthroughStore(dir);
  store.save([record]);
  manager = reload();
  expect(() => add()).toThrow();
  manager.ink(id, a.id, frameAttachmentId, 'undo');
  add();
  expect(reload().get(id)?.annotations?.[0].strokes).toHaveLength(500);
  manager.end(id);
  const capture = vi.fn(async () => Buffer.alloc(0));
  await expect(manager.captureContent(id, a.id, capture)).rejects.toThrow(/ended/);
  expect(capture).not.toHaveBeenCalled();
});

it('keeps the annotated frame pinned when a queued case becomes ready', async () => {
  const { id } = start();
  const frameAttachmentId = await manager.addFrame(id, 'build/icon.png', 'image/png');
  const parent = manager.addStep(id, { ...step, frameAttachmentId });
  await manager.interject(id, parent.id, 'case', 'More', async () => {}, 'queue');
  manager.freeze(id, parent.id, frameAttachmentId);
  const child = manager.getActive()!.steps[1];
  manager.updateStep(id, child.id, { seeding: false });
  expect(manager.getActive()).toMatchObject({ frozen: true, userViewedStepId: parent.id, liveStepId: child.id });
});
