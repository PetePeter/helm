import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WalkthroughManager } from '../src/session/walkthrough-manager.js';
import { createWalkthroughStore } from '../src/session/walkthrough-persistence.js';

import { flattenWalkthroughFrame } from '../src/session/walkthrough-flatten.js';
import { MAX_STEP_FRAMES } from '../src/types/walkthrough.js';

it('rejects oversized PNG dimensions before decoding the frame', async () => {
  const image = readFileSync('build/icon.png');
  image.writeUInt32BE(100000, 16);
  await expect(flattenWalkthroughFrame(image, [], '#000000')).rejects.toThrow(/dimensions/);
});

it('keeps the original and its ink when replacing another frame and enforces the append cap', async () => {
  const { id } = start();
  const source = 'build/icon.png';
  const original = await manager.addFrame(id, source, 'image/png');
  const { id: stepId } = manager.addStep(id, { ...step, frameAttachmentId: original });
  manager.freeze(id, stepId, original);
  manager.ink(id, stepId, original, { tool: 'pen', points: [{ x: 1, y: 2 }] }, '#ff0000');
  const append = () => manager.appendFrame(id, stepId, source, 'image/png', 'Next');
  const { frameId } = await append();
  expect(() => manager.selectFrame(id, stepId, 'unknown')).toThrow();
  manager.selectFrame(id, stepId, frameId);
  const replacement = await manager.addFrame(id, source, 'image/png');
  manager.updateStep(id, stepId, { frameAttachmentId: replacement });
  expect(reload().get(id)).toMatchObject({
    steps: [{ frames: [{ frameId: original }, { frameId: replacement, label: 'Next' }] }],
    annotations: [{ frameAttachmentId: original }],
  });
  expect(manager.getFrame(id, frameId)).toBeUndefined();
  for (let i = 2; i < MAX_STEP_FRAMES - 1; i++) await append();
  const results = await Promise.allSettled([append(), append()]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(reload().get(id)?.steps[0].frames).toHaveLength(MAX_STEP_FRAMES);
  await expect(append()).rejects.toThrow(/limit/);
});

it('removes an in-flight append when the owner ends during the file read', async () => {
  const { id } = start();
  const { id: stepId } = manager.addStep(id, step);
  const pending = manager.appendFrame(id, stepId, 'build/icon.png', 'image/png');
  manager.end(id);
  await expect(pending).rejects.toThrow(/ended/);
  const index = join(dir, 'walkthrough-frames', 'index.json');
  expect(JSON.parse(readFileSync(index, 'utf8')).frames).toEqual([]);
  expect(reload().get(id)?.steps[0].frameAttachmentId).toBeUndefined();
});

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

it('persists issue status after the walkthrough ends without reopening it', () => {
  const record = start();
  const { id: stepId } = manager.addStep(record.id, step);
  manager.setStatus(record.id, 'ended');
  const ended = manager.get(record.id)!;
  ended.issues = [{ planId: 'p', stepId, status: 'investigating' }];
  createWalkthroughStore(dir).save([ended]);
  for (const status of ['no factory', 'planned', 'building', 'blocked', 'fixed'] as const) {
    expect(reload().updateIssue('p', () => status)).toBe(true);
    expect(reload().get(record.id)).toMatchObject({ status: 'ended', issues: [{ status }] });
  }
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

it('keeps a resolved Wait case when push verification fails', async () => {
  const { id } = start();
  const parent = manager.addStep(id, step);
  await expect(manager.interject(id, parent.id, 'case', 'More', async () => {
    const child = manager.getActive()!.steps[1];
    manager.updateStep(id, child.id, { seeding: false });
    manager.updateStep(id, child.id, { outcome: 'pass' });
    throw new Error('offline');
  }, 'wait')).rejects.toThrow('offline');
  expect(reload().getActive()).toMatchObject({ status: 'running', steps: [parent, { outcome: 'pass' }] });
});

it.each(['pause', 'resume'] as const)('preserves a later status decision after failed %s', async kind => {
  const { id } = start();
  const before = kind === 'pause' ? 'running' : 'paused';
  const after = kind === 'pause' ? 'paused' : 'running';
  manager.setStatus(id, before);
  await expect(manager.interject(id, null, kind, '', async () => {
    manager.setStatus(id, before);
    manager.setStatus(id, after);
    throw new Error('offline');
  })).rejects.toThrow('offline');
  expect(reload().getActive()?.status).toBe(after);
});

it.each([true, false])('delivers once with a late waiter and push failure=%s', async fails => {
  const { id } = start();
  let waiting!: ReturnType<typeof manager.waitInput>;
  await manager.interject(id, null, 'pause', '', async () => {
    waiting = manager.waitInput(id, 20);
    if (fails) throw new Error('offline');
  });
  expect(await waiting).toMatchObject(fails ? { kind: 'pause', delivered: true } : { timeout: true });
  expect(manager.getActive()?.status).toBe('paused');
  expect(manager.getActive()?.interjections?.[0].failed).toBeFalsy();
  expect(await manager.waitInput(id, 0)).toEqual({ timeout: true });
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
