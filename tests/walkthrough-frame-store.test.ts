import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { decodeHelmImgUrl, encodeHelmImgUrl, mimeForPath } from '../src/electron/helm-img-protocol.js';
import { MAX_FRAME_BYTES, WalkthroughFrameStore } from '../src/session/walkthrough-frame-store.js';

const png = readFileSync('build/icon.png');
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==', 'base64');
let dir: string;
let store: WalkthroughFrameStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'frames-'));
  store = new WalkthroughFrameStore(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('persists a snapshot from a file and resolves its original bytes through helm-img', async () => {
  const path = join(dir, 'source');
  writeFileSync(path, png);
  const id = await store.addFrame('walk', path, 'image/png');
  rmSync(path);
  const frame = new WalkthroughFrameStore(dir).getFrame('walk', id)!;
  expect(frame.sha256).toEqual(createHash('sha256').update(png).digest('hex'));
  const resolved = decodeHelmImgUrl(encodeHelmImgUrl(frame.path))!;
  expect(mimeForPath(resolved)).toBe('image/png');
  expect(readFileSync(resolved).equals(png)).toBe(true);
});

it('isolates ownership and removes all stored frames including unlinked ones', async () => {
  const id = await store.addFrame('a', jpeg, 'image/jpeg');
  const spare = await store.addFrame('a', png, 'image/png');
  const other = await store.addFrame('b', jpeg, 'image/jpeg');
  const paths = [id, spare].map(key => store.getFrame('a', key)!.path);
  expect(mimeForPath(paths[0])).toBe('image/jpeg');
  expect(store.getFrame('b', id)).toBeUndefined();
  store.deleteWalkthrough('a');
  expect(paths.some(existsSync)).toBe(false);
  expect(new WalkthroughFrameStore(dir).getFrame('a', id)).toBeUndefined();
  expect(readFileSync(store.getFrame('b', other)!.path)).toEqual(jpeg);
});

it('rejects traversal, invalid content, mismatches, unsupported types and excess bytes', async () => {
  await expect(store.addFrame('../outside', png, 'image/png')).rejects.toThrow();
  await expect(store.addFrame('a', Buffer.from('text'), 'image/png')).rejects.toThrow();
  await expect(store.addFrame('a', png, 'image/jpeg')).rejects.toThrow();
  await expect(store.addFrame('a', png, 'image/svg+xml')).rejects.toThrow();
  await expect(store.addFrame('a', Buffer.alloc(MAX_FRAME_BYTES + 1), 'image/png')).rejects.toThrow(/size/i);
  expect(() => store.deleteWalkthrough('..')).toThrow();
});

it('cannot publish a late capture after deletion', async () => {
  const capture = store.addFrame('walk', png, 'image/png');
  store.deleteWalkthrough('walk');
  await expect(capture).rejects.toThrow(/deleted/);
});

it.each(['{', '{"version":1,"frames":[null]}'])('recovers from corrupt index %s', async bad => {
  const id = await store.addFrame('walk', png, 'image/png');
  writeFileSync(join(dir, 'walkthrough-frames', 'index.json'), bad);
  expect(store.getFrame('walk', id)).toBeUndefined();
  const next = await store.addFrame('walk', jpeg, 'image/jpeg');
  expect(store.getFrame('walk', next)?.mime).toBe('image/jpeg');
});
