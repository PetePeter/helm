/**
 * Attachment storage on the compaction-snapshot path. Each snapshot streams a
 * transcript of up to 100 MB in as an attachment and prunes older ones; none of
 * that may hold the main thread, and the index (rewritten whole, non-atomically,
 * on every add/delete before) must not be a sync write per call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ArtifactAttachmentManager, MAX_ATTACHMENT_BYTES } from '../src/session/artifact-attachment-manager.js';
import { makeTempRoot } from './helpers/temp-root.js';

let root: string;
let manager: ArtifactAttachmentManager;
const indexFile = () => join(root, 'artifact-attachments', 'index.json');
const entries = () => readdirSync(join(root, 'artifact-attachments'));

beforeEach(() => {
  root = makeTempRoot('helm-attachment-wb-');
  manager = new ArtifactAttachmentManager(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('streamed attachments', () => {
  it('produce the same record and bytes as add()', async () => {
    const bytes = Buffer.from('line one\nline two\n');
    const sync = manager.add('art-sync', { filename: 'transcript.jsonl', content: bytes, contentType: 'text/plain' });

    const sink = await manager.beginStreamedAttachment('art-stream', { filename: 'transcript.jsonl', contentType: 'text/plain' });
    await sink.write(bytes.subarray(0, 5));
    await sink.write(bytes.subarray(5));
    const streamed = await sink.commit();

    expect({ ...streamed, id: '', artifactId: '', relativePath: '', createdAt: 0 })
      .toEqual({ ...sync, id: '', artifactId: '', relativePath: '', createdAt: 0 });
    expect(streamed.relativePath).toBe(`art-stream/${streamed.id}.jsonl`);
    expect(readFileSync(manager.getPath('art-stream', streamed.id))).toEqual(bytes);
    expect(manager.list('art-stream')).toEqual([streamed]);
  });

  it('exist only once committed: a partial file is never indexed or left as the attachment', async () => {
    const sink = await manager.beginStreamedAttachment('art-1', { filename: 'transcript.jsonl' });
    await sink.write(Buffer.from('half'));

    expect(manager.list('art-1')).toEqual([]);
    expect(readdirSync(join(root, 'artifact-attachments', 'art-1')).every(name => name.endsWith('.part'))).toBe(true);

    await sink.abort();
    expect(readdirSync(join(root, 'artifact-attachments', 'art-1'))).toEqual([]);
    expect(manager.list('art-1')).toEqual([]);
  });

  it('refuse to grow past the attachment cap', async () => {
    const sink = await manager.beginStreamedAttachment('art-1', { filename: 'big.bin' });
    await sink.write(Buffer.alloc(1024));
    await expect(sink.write({ byteLength: MAX_ATTACHMENT_BYTES } as unknown as Buffer)).rejects.toThrow(/size limit/);
    await sink.abort();
  });
});

describe('attachment index write-behind', () => {
  it('is written on the next turn, not synchronously inside each add', () => {
    manager.add('art-1', { filename: 'a.txt', content: Buffer.from('a') });
    manager.add('art-1', { filename: 'b.txt', content: Buffer.from('b') });

    expect(existsSync(indexFile())).toBe(false);
    expect(manager.list('art-1')).toHaveLength(2); // served from memory meanwhile
  });

  it('drain() lands it atomically, and a fresh manager reads it back', async () => {
    const a = manager.add('art-1', { filename: 'a.txt', content: Buffer.from('a') });
    const b = manager.add('art-2', { filename: 'b.txt', content: Buffer.from('b') });
    manager.delete('art-1', a.id);
    await manager.drain();

    expect(entries().some(name => name.endsWith('.tmp'))).toBe(false);
    const again = new ArtifactAttachmentManager(root);
    expect(again.list('art-1')).toEqual([]);
    expect(again.list('art-2')).toEqual([b]);
  });

  it('is written by itself, without anyone asking', async () => {
    vi.useFakeTimers();
    try {
      const fresh = new ArtifactAttachmentManager(root);
      fresh.add('art-1', { filename: 'a.txt', content: Buffer.from('a') });
      await vi.advanceTimersByTimeAsync(50);
      await vi.waitFor(() => expect(existsSync(indexFile())).toBe(true), { timeout: 2000, interval: 10 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a damaged index file aside instead of silently replacing it', async () => {
    mkdirSync(join(root, 'artifact-attachments'), { recursive: true });
    writeFileSync(indexFile(), '{ not json');

    const fresh = new ArtifactAttachmentManager(root);
    fresh.add('art-1', { filename: 'a.txt', content: Buffer.from('a') });
    await fresh.drain();

    expect(entries().some(name => name.startsWith('index.json.corrupt-'))).toBe(true);
    expect(new ArtifactAttachmentManager(root).list('art-1')).toHaveLength(1);
  });
});

describe('deleting attachments does not wait for the disk', () => {
  it('removes the artifact directory from view at once and from disk in the background', async () => {
    const a = manager.add('art-1', { filename: 'transcript.jsonl', content: Buffer.alloc(2048, 1) });
    const dir = join(root, 'artifact-attachments', 'art-1');
    expect(existsSync(join(dir, `${a.id}.jsonl`))).toBe(true);

    manager.deleteForArtifact('art-1');

    expect(existsSync(dir)).toBe(false);
    expect(manager.list('art-1')).toEqual([]);
    await vi.waitFor(() => expect(entries().filter(name => name.startsWith('.trash-'))).toEqual([]), { timeout: 5000 });
  });

  it('a single attachment delete goes the same way', async () => {
    const a = manager.add('art-1', { filename: 'a.bin', content: Buffer.alloc(16, 2) });
    expect(manager.delete('art-1', a.id)).toBe(true);

    expect(existsSync(join(root, 'artifact-attachments', 'art-1', `${a.id}.bin`))).toBe(false);
    await vi.waitFor(() => expect(entries().filter(name => name.startsWith('.trash-'))).toEqual([]), { timeout: 5000 });
  });

  it('clears trash a crash left behind on the next run', async () => {
    mkdirSync(join(root, 'artifact-attachments', '.trash-leftover'), { recursive: true });
    writeFileSync(join(root, 'artifact-attachments', '.trash-leftover', 'big.jsonl'), 'x');

    new ArtifactAttachmentManager(root).list('anything'); // first touch loads the index and sweeps
    await vi.waitFor(() => expect(entries().filter(name => name.startsWith('.trash-'))).toEqual([]), { timeout: 5000 });
  });
});
