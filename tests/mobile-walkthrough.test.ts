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
