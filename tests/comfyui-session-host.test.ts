/**
 * ComfyUiSessionHost — the reply to the session that asked for a generation.
 *
 * The real host, attachment store and API client run against a fake ComfyUI
 * server (stubbed fetch). The endpoint is deliberately not local: a local one
 * makes the GPU lease unload the user's LM Studio model.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactAttachmentManager } from '../src/session/artifact-attachment-manager.js';
import { ComfyUiSessionHost } from '../src/session/comfyui/comfyui-session-host.js';
import { cloneDefaultComfyUiConfigForKind } from '../src/session/comfyui/comfyui-config.js';
import type { Artifact } from '../src/types/artifact.js';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const ENDPOINT = 'http://comfy.test:8188';
const COMFY_SESSION = 'comfy-session';
const REQUESTER = 'llm-session';
const JOB_TIMEOUT_MS = 30_000;

type History = { status: { completed?: boolean; status_str?: string }; outputs?: Record<string, unknown> };

interface Notification { requesterSessionId: string; comfySessionId: string; text: string }

describe('ComfyUI requester reply', () => {
  let rootDir: string;
  let notifications: Notification[];
  let recordedPrompts: Array<{ sessionId: string; text: string }>;
  let notifyRequester: (requesterSessionId: string, comfySessionId: string, text: string) => Promise<void>;
  let host: ComfyUiSessionHost;
  let history: () => History;
  let promptsSubmitted: number;
  let artifacts: Artifact[];
  let attachments: ArtifactAttachmentManager;
  let deletedAttachments: Array<{ sessionId: string; artifactId: string; attachmentId: string }>;

  const config = { ...cloneDefaultComfyUiConfigForKind('image'), endpoint: ENDPOINT };
  const profile = config.profiles[0];
  const completedWith = (...filenames: string[]): History => ({
    status: { completed: true },
    outputs: { [profile.outputNodeIds[0]]: { images: filenames.map(filename => ({ filename, type: 'output' })) } },
  });

  beforeEach(() => {
    // Only the timers are fake: the host waits 2 s between ComfyUI polls, while its file writes stay real.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    rootDir = mkdtempSync(join(tmpdir(), 'helm-comfy-host-test-'));
    notifications = [];
    recordedPrompts = [];
    notifyRequester = async (requesterSessionId, comfySessionId, text) => {
      notifications.push({ requesterSessionId, comfySessionId, text });
    };
    history = () => completedWith('result.png');
    promptsSubmitted = 0;
    artifacts = [];
    attachments = new ArtifactAttachmentManager(rootDir);
    deletedAttachments = [];

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === '/system_stats' || url.pathname === '/free') return new Response('{}');
      if (url.pathname === '/prompt') {
        promptsSubmitted += 1;
        return new Response(JSON.stringify({ prompt_id: 'prompt-1' }));
      }
      if (url.pathname === '/upload/image') return new Response(JSON.stringify({ name: 'reference.png', subfolder: '' }));
      if (url.pathname === '/history/prompt-1') return new Response(JSON.stringify({ 'prompt-1': history() }));
      if (url.pathname === '/view') return new Response(Buffer.from([137, 80, 78, 71]));
      if (url.pathname === '/api/jobs/prompt-1/cancel') return new Response(JSON.stringify({ cancelled: true }));
      if (url.pathname === '/queue') return new Response(JSON.stringify({ queue_running: [] }));
      throw new Error(`Unexpected ComfyUI request: ${url.pathname}`);
    }));

    host = new ComfyUiSessionHost({
      tempDir: rootDir,
      storesForProfile: () => ({
        artifacts: {
          getForSession: sessionId => artifacts.filter(artifact => artifact.sessionId === sessionId),
          create: (sessionId, title) => {
            const artifact = { id: `artifact-${artifacts.length + 1}`, sessionId, title } as Artifact;
            artifacts.push(artifact);
            return artifact;
          },
        },
        attachments,
      }),
      onAttachmentDeleted: (sessionId, artifactId, attachmentId) => {
        deletedAttachments.push({ sessionId, artifactId, attachmentId });
      },
      postChat: async () => undefined,
      recordPrompt: (sessionId, text) => { recordedPrompts.push({ sessionId, text }); },
      notifyRequester: (...args) => notifyRequester(...args),
    });
    host.create(COMFY_SESSION, config);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    rmSync(rootDir, { recursive: true, force: true });
  });

  /** Runs the poll clock forward until the condition holds; the deadline is real time, for the real file writes. */
  async function advanceUntil(done: () => boolean): Promise<void> {
    const deadline = Date.now() + JOB_TIMEOUT_MS;
    while (!done() && Date.now() < deadline) {
      await vi.advanceTimersByTimeAsync(500);
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  async function waitForNotifications(count: number): Promise<void> {
    await advanceUntil(() => notifications.length >= count);
    expect(notifications).toHaveLength(count);
  }

  /** Absolute paths named in a notification, one per line. */
  const pathsIn = (text: string) => text.split('\n').filter(line => line.startsWith(rootDir));

  it('tells the requester why a generation failed', async () => {
    history = () => ({ status: { status_str: 'error' } });

    host.submit(COMFY_SESSION, 'a broken lake', undefined, undefined, REQUESTER);

    await waitForNotifications(1);
    expect(notifications[0].text).toContain('Generation failed: ComfyUI reported a workflow error');
    expect(pathsIn(notifications[0].text)).toHaveLength(0);
  }, JOB_TIMEOUT_MS);

  it('keeps the queue moving when the requester cannot be reached', async () => {
    notifyRequester = async (requesterSessionId, comfySessionId, text) => {
      if (requesterSessionId === 'closed-session') throw new Error('Session not found: closed-session');
      notifications.push({ requesterSessionId, comfySessionId, text });
    };

    host.submit(COMFY_SESSION, 'for a session that closed', undefined, undefined, 'closed-session');
    host.submit(COMFY_SESSION, 'for a live session', undefined, undefined, REQUESTER);

    await waitForNotifications(1);
    expect(notifications[0].requesterSessionId).toBe(REQUESTER);
    expect(pathsIn(notifications[0].text)).toHaveLength(1);
  }, JOB_TIMEOUT_MS * 2);

  it('deletes stored images and their chat references on session close, preserving other files', async () => {
    const referencePath = join(rootDir, 'reference.png');
    writeFileSync(referencePath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]));
    host.submit(COMFY_SESSION, 'use this reference', undefined, undefined, REQUESTER, referencePath);

    await waitForNotifications(1);
    const artifact = artifacts.find(item => item.sessionId === COMFY_SESSION)!;
    const images = attachments.list(artifact.id).filter(item => item.contentType?.startsWith('image/'));
    expect(images).toHaveLength(2); // Uploaded reference plus generated result.
    const imagePaths = images.map(item => attachments.getPath(artifact.id, item.id));
    const document = attachments.add(artifact.id, {
      filename: 'notes.txt', content: Buffer.from('keep'), contentType: 'text/plain',
    });

    // PTY removal alone also happens during app shutdown; storage expires only
    // when SessionManager confirms that the session itself has closed.
    host.remove(COMFY_SESSION);
    expect(imagePaths.every(path => existsSync(path))).toBe(true);

    host.closeSession(COMFY_SESSION);
    expect(imagePaths.every(path => !existsSync(path))).toBe(true);
    expect(attachments.list(artifact.id).map(item => item.id)).toEqual([document.id]);
    expect(deletedAttachments).toEqual(images.map(item => ({
      sessionId: COMFY_SESSION, artifactId: artifact.id, attachmentId: item.id,
    })));
  }, JOB_TIMEOUT_MS);

  it('aborts a failed restore without deleting stored images', async () => {
    host.submit(COMFY_SESSION, 'keep these files', undefined, undefined, REQUESTER);
    await waitForNotifications(1);

    const artifact = artifacts.find(item => item.sessionId === COMFY_SESSION)!;
    const images = attachments.list(artifact.id).filter(item => item.contentType?.startsWith('image/'));
    const imagePaths = images.map(item => attachments.getPath(artifact.id, item.id));

    host.abortSession(COMFY_SESSION);

    expect(imagePaths.every(path => existsSync(path))).toBe(true);
    expect(attachments.list(artifact.id).map(item => item.id)).toEqual(images.map(item => item.id));
    expect(deletedAttachments).toEqual([]);
    expect(() => host.submit(COMFY_SESSION, 'should fail')).toThrow(/not running/i);
  }, JOB_TIMEOUT_MS);

  it('removes a generated image that finishes storing after session close', async () => {
    let signalStorageStarted!: () => void;
    let releaseStorage!: () => void;
    let signalStorageFinished!: () => void;
    let storageOutcome: { ok: true } | { ok: false; error: string } | undefined;
    const storageStarted = new Promise<void>(resolve => { signalStorageStarted = resolve; });
    const storageFinished = new Promise<void>(resolve => { signalStorageFinished = resolve; });
    const storageGate = new Promise<void>(resolve => { releaseStorage = resolve; });
    const store = attachments.addGeneratedMediaFromFile.bind(attachments);
    vi.spyOn(attachments, 'addGeneratedMediaFromFile').mockImplementation(async (artifactId, input) => {
      signalStorageStarted();
      await storageGate;
      try {
        const stored = await store(artifactId, input);
        storageOutcome = { ok: true };
        return stored;
      } catch (error) {
        storageOutcome = { ok: false, error: String(error) };
        throw error;
      } finally {
        signalStorageFinished();
      }
    });

    host.submit(COMFY_SESSION, 'a closing session', undefined, undefined, REQUESTER);
    let started = false;
    void storageStarted.then(() => { started = true; });
    await advanceUntil(() => started);
    expect(started).toBe(true);
    const artifact = artifacts.find(item => item.sessionId === COMFY_SESSION)!;
    host.closeSession(COMFY_SESSION);
    releaseStorage();

    await storageFinished;
    await waitForNotifications(1);
    expect(storageOutcome).toEqual({ ok: true });
    expect(attachments.list(artifact.id).filter(item => item.contentType?.startsWith('image/'))).toHaveLength(0);
    expect(deletedAttachments).toEqual([{
      sessionId: COMFY_SESSION,
      artifactId: artifact.id,
      attachmentId: expect.any(String),
    }]); // Cleanup also covers the late result even though it was never posted.
  }, JOB_TIMEOUT_MS);
});
