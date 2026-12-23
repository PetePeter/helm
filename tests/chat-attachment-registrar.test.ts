import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactAttachmentManager, MAX_ATTACHMENT_BYTES } from '../src/session/artifact-attachment-manager.js';
import {
  createChatAttachmentRegistrar,
  createChatAttachmentUploader,
  type ChatAttachmentArtifacts,
} from '../src/session/chat/chat-attachment-registrar.js';
import { ChatBroker } from '../src/session/chat/chat-broker.js';
import type { Artifact } from '../src/types/artifact.js';
import type { ChatBridge, ChatOutboundMessage } from '../src/session/chat/chat-bridge.js';

/**
 * A real-enough artifact store: the registrar's whole job is deciding WHICH
 * artifact a chat file is filed under, and a mock that answers whatever it is
 * asked would not test that decision.
 */
class FakeArtifacts implements ChatAttachmentArtifacts {
  private readonly bySession = new Map<string, Artifact[]>();
  creates = 0;

  getForSession(sessionId: string): Artifact[] {
    return this.bySession.get(sessionId) ?? [];
  }

  create(sessionId: string, title: string): Artifact {
    this.creates++;
    const artifact = {
      id: `art-${this.creates}`,
      sessionId,
      title,
      kind: 'markdown',
      versions: [{ version: 1, content: '', createdAt: 1 }],
      createdAt: 1,
      updatedAt: 1,
    } as unknown as Artifact;
    this.bySession.set(sessionId, [...this.getForSession(sessionId), artifact]);
    return artifact;
  }
}

describe('chat attachment registrar', () => {
  let configDir: string;
  let sourceDir: string;
  let attachments: ArtifactAttachmentManager;
  let artifacts: FakeArtifacts;
  let register: ReturnType<typeof createChatAttachmentRegistrar>;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'helm-chatfile-'));
    sourceDir = join(configDir, 'source');
    mkdirSync(sourceDir);
    attachments = new ArtifactAttachmentManager(configDir);
    artifacts = new FakeArtifacts();
    register = createChatAttachmentRegistrar({ artifacts, attachments });
  });

  afterEach(() => {
    rmSync(configDir, { recursive: true, force: true });
  });

  function writeSource(name: string, body = 'hello'): string {
    const path = join(sourceDir, name);
    writeFileSync(path, body);
    return path;
  }

  it('takes its own copy so the file survives the caller deleting theirs', () => {
    const path = writeSource('report.png', 'image-bytes');
    const ref = register('s1', path)!;

    rmSync(path);

    const slice = attachments.readSlice(ref.artifactId, ref.attachmentId);
    expect(slice.bytes.toString()).toBe('image-bytes');
  });

  it('keeps sessions apart', () => {
    const mine = register('s1', writeSource('a.png'))!;
    const theirs = register('s2', writeSource('b.png'))!;

    expect(theirs.artifactId).not.toBe(mine.artifactId);
  });

  it('refuses oversized pasted bytes before creating an empty Chat files artifact', () => {
    const upload = createChatAttachmentUploader({ artifacts, attachments });

    expect(() => upload('s1', {
      filename: 'large.bin',
      content: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1),
      contentType: 'application/octet-stream',
    })).toThrow('100 MB');
    expect(artifacts.creates).toBe(0);
  });

  it('reuses a pasted attachment when ChatBroker later registers its path', () => {
    const upload = createChatAttachmentUploader({ artifacts, attachments });
    const uploaded = upload('s1', {
      filename: 'clipboard.pdf',
      content: Buffer.from('%PDF'),
      contentType: 'application/pdf',
    });

    const registered = register('s1', uploaded.filePath!);

    expect(registered?.attachmentId).toBe(uploaded.attachmentId);
    expect(attachments.list(uploaded.artifactId)).toHaveLength(1);
  });
});

/** A bridge that records what it was handed, nothing more. */
class RecordingBridge implements ChatBridge {
  readonly seen: ChatOutboundMessage[] = [];
  constructor(readonly provider: string, private readonly available = true) {}
  isAvailable(): boolean {
    return this.available;
  }
  async sendToSession(message: ChatOutboundMessage) {
    this.seen.push(message);
    return { sent: true };
  }
}

describe('ChatBroker attachment registration', () => {
  it('registers the file ONCE however many surfaces are live', async () => {
    // Registering per bridge would store one photo twice and give the two
    // surfaces different ids for a file the user sent once.
    let calls = 0;
    const broker = new ChatBroker({
      registerAttachment: () => {
        calls++;
        return {
          artifactId: 'art-1',
          attachmentId: `att-${calls}`,
          filename: 'a.png',
          mimeType: 'image/png',
          sizeBytes: 3,
        };
      },
    });
    const lan = new RecordingBridge('lan');
    const mobile = new RecordingBridge('mobile');
    broker.register(lan);
    broker.register(mobile);

    await broker.send({ sessionId: 's1', text: 'look', filePath: 'C:\\tmp\\a.png' });

    expect(calls).toBe(1);
    expect(lan.seen[0].attachment?.attachmentId).toBe('att-1');
    expect(mobile.seen[0].attachment?.attachmentId).toBe('att-1');
  });

  it('still delivers the message when taking the file throws', async () => {
    const broker = new ChatBroker({
      registerAttachment: () => {
        throw new Error('disk full');
      },
    });
    const mobile = new RecordingBridge('mobile');
    broker.register(mobile);

    const results = await broker.send({ sessionId: 's1', text: 'look', filePath: 'C:\\tmp\\a.png' });

    expect(results[0].sent).toBe(true);
    expect(mobile.seen[0].attachment).toBeUndefined();
  });
});
