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
