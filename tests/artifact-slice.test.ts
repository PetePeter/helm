import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactAttachmentManager } from '../src/session/artifact-attachment-manager.js';
import {
  ARTIFACT_SLICE_MAX_BYTES,
  resolveSliceWindow,
} from '../src/session/artifact-download.js';

/**
 * Slicing exists so a phone can fetch a file bigger than one wire frame. Every
 * case here is a way a caller looping to `eof` could end up with a file that is
 * silently WRONG — short, padded, or truncated — which is worse than a failure
 * it can see.
 */
describe('resolveSliceWindow', () => {
  it('answers an offset past the end with nothing, rather than an error', () => {
    // A loop that lands exactly on the boundary asks once more. Throwing there
    // would make correct code look like a failure.
    expect(resolveSliceWindow(100, 500)).toEqual({ offset: 500, length: 0, eof: true });
  });

  it('refuses a length past the frame budget instead of quietly shortening it', () => {
    // Truncating would be indistinguishable from a short tail, and a caller
    // advancing by what it ASKED for would skip bytes and save a corrupt file.
    expect(() => resolveSliceWindow(10_000_000, 0, ARTIFACT_SLICE_MAX_BYTES + 1))
      .toThrow(/slice budget/);
  });
});

describe('ArtifactAttachmentManager.readSlice', () => {
  let configDir: string;
  let manager: ArtifactAttachmentManager;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'helm-slice-'));
    manager = new ArtifactAttachmentManager(configDir);
  });

  afterEach(() => {
    rmSync(configDir, { recursive: true, force: true });
  });

  /** A file well past the single-frame cap — the case that used to be refused. */
  function addLargeAttachment(bytes: number) {
    const content = Buffer.alloc(bytes);
    for (let i = 0; i < bytes; i++) content[i] = i % 251;
    return { attachment: manager.add('a1', { filename: 'photo.jpg', content }), content };
  }

  it('reassembles a file larger than one frame from consecutive slices', () => {
    const size = ARTIFACT_SLICE_MAX_BYTES * 2 + 1234;
    const { attachment, content } = addLargeAttachment(size);

    const parts: Buffer[] = [];
    let offset = 0;
    let eof = false;
    let calls = 0;
    while (!eof) {
      const slice = manager.readSlice('a1', attachment.id, offset, 64 * 1024);
      parts.push(slice.bytes);
      offset += slice.bytes.byteLength;
      eof = slice.window.eof;
      expect(slice.total).toBe(size);
      if (++calls > 100) throw new Error('slice loop never reached eof');
    }

    expect(Buffer.concat(parts).equals(content)).toBe(true);
  });

  it('reports the truth when the file shrinks under a reader', () => {
    const { attachment } = addLargeAttachment(200_000);
    const path = manager.getPath('a1', attachment.id);
    const window = { offset: 0, length: 64 * 1024 };

    writeFileSync(path, Buffer.alloc(100));
    const slice = manager.readSlice('a1', attachment.id, window.offset, window.length);

    // Padding the tail with zeroes would be saved as real bytes by the phone.
    expect(slice.bytes.byteLength).toBe(100);
    expect(slice.window.eof).toBe(true);
  });
});
