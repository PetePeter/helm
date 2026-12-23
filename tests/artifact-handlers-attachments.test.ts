/**
 * artifact:attachmentList / attachmentAdd / attachmentDelete — attachment CRUD
 * on an EXISTING artifact, running the real ArtifactManager and the real
 * ArtifactAttachmentManager against a throwaway temp dir. No mocking of the
 * units under test.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const handlers = new Map<string, Function>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: Function) => {
      handlers.set(channel, handler);
    }),
  },
  shell: { openPath: vi.fn() },
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
  BrowserWindow: { getFocusedWindow: vi.fn(() => null) },
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { setupArtifactHandlers } from '../src/electron/ipc/artifact-handlers.js';
import { ArtifactManager } from '../src/session/artifact-manager.js';
import { ArtifactAttachmentManager, MAX_ATTACHMENT_BYTES } from '../src/session/artifact-attachment-manager.js';

const SESSION = 'sess-1';

let testDir: string;
let artifactManager: ArtifactManager;
let attachmentManager: ArtifactAttachmentManager;
let artifactId: string;

function addAttachment(input: { filename: string; contentBase64: string; contentType?: string }) {
  return handlers.get('artifact:attachmentAdd')!({}, artifactId, input);
}

function uploadChatAttachment(input: { filename: string; contentBase64: string; contentType?: string }) {
  return handlers.get('artifact:chatAttachmentUpload')!({}, SESSION, input);
}

beforeEach(() => {
  handlers.clear();
  testDir = join(tmpdir(), `helm-test-artifact-attachments-${randomUUID()}`);
  mkdirSync(testDir, { recursive: true });

  artifactManager = new ArtifactManager(() => {});
  attachmentManager = new ArtifactAttachmentManager(testDir);
  setupArtifactHandlers(artifactManager, attachmentManager, undefined, '/app');

  artifactId = artifactManager.create(SESSION, 'Report', 'markdown', '# body', 'manual').id;
});

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true });
});

describe('artifact:attachmentAdd', () => {
  it('refuses files over the attachment cap before decoding', () => {
    // The check uses the base64 length (raw ≈ 3/4 of it), so exceed 4/3 of the cap.
    const huge = 'A'.repeat(Math.ceil(MAX_ATTACHMENT_BYTES * 4 / 3) + 1024);
    expect(() => addAttachment({ filename: 'big.bin', contentBase64: huge })).toThrow('100 MB');
  });
});

describe('artifact:chatAttachmentUpload', () => {
  it('rejects oversized content before creating a Chat files artifact', () => {
    const huge = 'A'.repeat(Math.ceil(MAX_ATTACHMENT_BYTES * 4 / 3) + 1024);

    expect(() => uploadChatAttachment({ filename: 'large.bin', contentBase64: huge })).toThrow('100 MB');
    expect(artifactManager.getForSession(SESSION).map(item => item.title)).toEqual(['Report']);
  });
});
