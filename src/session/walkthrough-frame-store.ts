import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { readWalkthroughFile } from './walkthrough-file.js';
import { writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { logger } from '../utils/logger.js';
import type { InkStroke } from '../types/walkthrough.js';
import { flattenWalkthroughFrame } from './walkthrough-flatten.js';
import { atomicWriteFile, atomicWriteFileSync, isRecord } from './persistence-utils.js';

export async function renderFramePng(frame: { path: string }, strokes: InkStroke[], color: string) {
  const bytes = await readWalkthroughFile(frame.path, MAX_FRAME_BYTES, 'frame');
  const png = await flattenWalkthroughFrame(bytes, strokes, color);
  checkSize(png.length);
  return png;
}

export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

interface Frame {
  id: string;
  walkthroughId: string;
  mime: 'image/png' | 'image/jpeg';
  sha256: string;
  size: number;
}

function checkSize(size: number): void {
  if (!size || size > MAX_FRAME_BYTES) throw new Error('Invalid walkthrough frame size');
}

async function snapshot(source: string | Uint8Array): Promise<Buffer> {
  if (typeof source !== 'string') {
    checkSize(source.byteLength);
    return Buffer.from(source);
  }
  return readWalkthroughFile(source, MAX_FRAME_BYTES, 'frame');
}

function checkOwner(id: string): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid walkthrough ID');
}

export class WalkthroughFrameStore {
  private readonly root: string;
  private readonly index: string;
  private readonly pending = new Set<{ walkthroughId: string }>();

  constructor(configDir: string) {
    this.root = resolve(configDir, 'walkthrough-frames');
    this.index = resolve(this.root, 'index.json');
  }

  private assertInside(path: string): void {
    if (dirname(path) !== this.root ||
        lstatSync(this.root, { throwIfNoEntry: false })?.isSymbolicLink() ||
        lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Unsafe walkthrough frame path');
    }
  }

  private pathFor(frame: Frame): string {
    if (!/^[a-f0-9-]{36}$/.test(frame.id)) throw new Error('Invalid frame ID');
    const path = resolve(this.root, frame.id + (frame.mime === 'image/png' ? '.png' : '.jpg'));
    this.assertInside(path);
    return path;
  }

  private frames(): Frame[] {
    this.assertInside(this.index);
    if (!existsSync(this.index)) return [];
    const raw = readFileSync(this.index, 'utf8');
    try {
      const index = JSON.parse(raw);
      if (index?.version !== 1 || !Array.isArray(index.frames) ||
          !index.frames.every((f: unknown) => isRecord(f)
            && typeof f.id === 'string' && /^[a-f0-9-]{36}$/.test(f.id)
            && typeof f.walkthroughId === 'string' && /^[a-zA-Z0-9_-]+$/.test(f.walkthroughId)
            && (f.mime === 'image/png' || f.mime === 'image/jpeg')
            && typeof f.sha256 === 'string' && /^[a-f0-9]{64}$/.test(f.sha256)
            && typeof f.size === 'number' && Number.isSafeInteger(f.size) && f.size > 0 && f.size <= MAX_FRAME_BYTES)) {
        throw new Error('Invalid frame index');
      }
      return index.frames;
    } catch (error) {
      logger.error(`[Walkthrough] Ignoring corrupt frame index ${this.index}: ${error}`);
      return [];
    }
  }

  private save(frames: Frame[]): void {
    atomicWriteFileSync(this.index, JSON.stringify({ version: 1, frames }));
  }

  async addFrame(walkthroughId: string, source: string | Uint8Array, mime: string): Promise<string> {
    checkOwner(walkthroughId);
    if (mime !== 'image/png' && mime !== 'image/jpeg') throw new Error('Unsupported frame MIME');
    const capture = { walkthroughId };
    this.pending.add(capture);
    try {
      return await this.persist(capture, source, mime);
    } finally {
      this.pending.delete(capture);
    }
  }

  private async persist(capture: { walkthroughId: string }, source: string | Uint8Array, mime: Frame['mime']): Promise<string> {
    const bytes = await snapshot(source);
    const valid = mime === 'image/png'
      ? bytes.length >= 45 && bytes.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452'
        && bytes.subarray(-12).toString('hex') === '0000000049454e44ae426082'
      : bytes.length >= 16 && bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
        && bytes.subarray(-2).toString('hex') === 'ffd9';
    if (!valid) throw new Error('Frame content does not match MIME');
    const frame: Frame = {
      id: randomUUID(), walkthroughId: capture.walkthroughId, mime, size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    const path = this.pathFor(frame);
    mkdirSync(this.root, { recursive: true });
    try {
      await writeFile(path, bytes, { flag: 'wx' });
      if (!this.pending.has(capture)) throw new Error('Walkthrough deleted during capture');
      // Keep index read-modify-write together across concurrent captures.
      this.save([...this.frames(), frame]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') rmSync(path, { force: true });
      throw error;
    }
    return frame.id;
  }

  getFrame(walkthroughId: string, id: string): (Frame & { path: string }) | undefined {
    checkOwner(walkthroughId);
    const frame = this.frames().find(f => f.walkthroughId === walkthroughId && f.id === id);
    return frame && { ...frame, path: this.pathFor(frame) };
  }

  private inkPath(frame: Frame) {
    const path = resolve(this.root, frame.id + '.ink.png');
    this.assertInside(path);
    return path;
  }

  async flatten(walkthroughId: string, id: string, strokes: InkStroke[], color: string) {
    const frame = this.getFrame(walkthroughId, id);
    if (!frame) throw new Error('Unknown walkthrough frame');
    const png = await renderFramePng(frame, strokes, color);
    const path = this.inkPath(frame);
    await atomicWriteFile(path, png);
    if (!this.getFrame(walkthroughId, id)) {
      rmSync(path, { force: true });
      throw new Error('Frame removed during export');
    }
    return path;
  }

  deleteFrame(walkthroughId: string, id: string): void {
    checkOwner(walkthroughId);
    this.removeWhere(frame => frame.walkthroughId === walkthroughId && frame.id === id);
  }

  deleteWalkthrough(walkthroughId: string): void {
    checkOwner(walkthroughId);
    for (const capture of this.pending) {
      if (capture.walkthroughId === walkthroughId) this.pending.delete(capture);
    }
    this.removeWhere(frame => frame.walkthroughId === walkthroughId);
  }

  sweepOrphans(known: ReadonlySet<string>): void {
    this.removeWhere(frame => !known.has(frame.walkthroughId));
  }

  private removeWhere(remove: (frame: Frame) => boolean): void {
    const frames = this.frames();
    const stale = frames.filter(remove);
    if (!stale.length) return;
    for (const frame of stale) {
      rmSync(this.pathFor(frame), { force: true });
      rmSync(this.inkPath(frame), { force: true });
    }
    this.save(frames.filter(frame => !remove(frame)));
  }
}
