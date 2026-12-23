import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ArtifactAttachmentManager } from '../src/session/artifact-attachment-manager.js';
import { mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

// Use a real temp directory for each test run
let testDir: string;

vi.mock('../src/utils/app-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/app-paths.js')>();
  return {
    ...actual,
    getConfigDir: () => testDir,
  };
});

describe('ArtifactAttachmentManager', () => {
  let manager: ArtifactAttachmentManager;

  beforeEach(() => {
    testDir = join(tmpdir(), `helm-test-attachments-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
    manager = new ArtifactAttachmentManager(testDir);
  });

  it('deletes all attachments for an artifact', () => {
    manager.add('artifact-1', { filename: 'a.txt', content: Buffer.from('a') });
    manager.add('artifact-1', { filename: 'b.txt', content: Buffer.from('b') });
    const a3 = manager.add('artifact-2', { filename: 'c.txt', content: Buffer.from('c') });

    const deleted = manager.deleteForArtifact('artifact-1');
    expect(deleted).toBe(2);

    // artifact-1 dir should be gone
    expect(existsSync(join(testDir, 'artifact-attachments', 'artifact-1'))).toBe(false);
    // artifact-2 should still exist
    expect(manager.get('artifact-2', a3.id)).toBeTruthy();
  });

  it('prunes orphan attachments not in the live set', () => {
    manager.add('artifact-1', { filename: 'a.txt', content: Buffer.from('a') });
    manager.add('artifact-2', { filename: 'b.txt', content: Buffer.from('b') });
    const a3 = manager.add('artifact-3', { filename: 'c.txt', content: Buffer.from('c') });

    // Only artifact-1 and artifact-3 are live
    manager.pruneOrphans(new Set(['artifact-1', 'artifact-3']));

    expect(manager.get('artifact-1', a3.id)).toBeNull(); // wrong artifact
    expect(manager.get('artifact-3', a3.id)).toBeTruthy();
  });

  it('sanitizes filenames with dangerous characters', () => {
    const attachment = manager.add('artifact-1', {
      filename: '../../../etc/passwd',
      content: Buffer.from('safe'),
    });
    // Should not contain path separators
    expect(attachment.filename).not.toContain('/');
    expect(attachment.filename).not.toContain('..');
  });

  it('copyForArtifact() duplicates files and index entries under the new artifact, surviving the source', () => {
    const attachment = manager.add('artifact-1', { filename: 'shot.png', content: Buffer.from('png-bytes'), contentType: 'image/png' });

    expect(manager.copyForArtifact('artifact-1', 'artifact-2')).toBe(1);
    manager.deleteForArtifact('artifact-1');

    const [copy] = manager.list('artifact-2');
    expect(copy).toMatchObject({ id: attachment.id, filename: 'shot.png', contentType: 'image/png', sizeBytes: 9 });
    expect(copy.relativePath).toBe(attachment.relativePath.replace('artifact-1', 'artifact-2'));
    expect(readFileSync(manager.getPath('artifact-2', attachment.id), 'utf8')).toBe('png-bytes');
  });
});

