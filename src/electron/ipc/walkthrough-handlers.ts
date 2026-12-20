import { logger } from '../../utils/logger.js';
import { readFile } from 'node:fs/promises';
import type { IpcMain } from 'electron';
import type { IssueDependencies, WalkthroughManager } from '../../session/walkthrough-manager.js';
import type { CaseMode, InkStroke, InterjectionKind, WalkthroughContext, WalkthroughLayout, WalkthroughStatus } from '../../types/walkthrough.js';

interface Dependencies extends IssueDependencies {
  ipc: Pick<IpcMain, 'handle'>;
  manager: WalkthroughManager;
  send: (sessionId: string, text: string, options: { source: 'desktop'; walkthrough: WalkthroughContext }) => Promise<{ deliveryStatus: string }>;
  hasSession: (sessionId: string) => boolean;
}

export function registerWalkthroughHandlers({ ipc, manager, hasSession, send, owner, flatten }: Dependencies): void {
  function requireSession(sessionId: string) {
    if (typeof sessionId !== 'string' || !sessionId || !hasSession(sessionId)) throw new Error('Unknown session');
  }

  function owned(sessionId: string, id: string) {
    requireSession(sessionId);
    const record = manager.get(id);
    if (record?.sessionId !== sessionId) throw new Error('Unknown walkthrough for session');
    return record;
  }

  ipc.handle('walkthrough:get', (_, sessionId: string, id: string) => owned(sessionId, id));
  ipc.handle('walkthrough:frame', async (_, sessionId: string, id: string, frameId: string) => {
    owned(sessionId, id);
    const frame = manager.getFrame(id, frameId);
    if (!frame) throw new Error('Unknown frame');
    const bytes = await readFile(frame.path);
    return `data:${frame.mime};base64,${bytes.toString('base64')}`;
  });
  ipc.handle('walkthrough:list', (_, sessionId: string) => {
    requireSession(sessionId);
    return manager.list().filter(record => record.sessionId === sessionId);
  });
  ipc.handle('walkthrough:capture', async ({ sender }, sessionId: string, id: string, stepId: string,
                                           rect: Electron.Rectangle) => {
    owned(sessionId, id);
    const { x, y, width, height } = rect;
    if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width < 1 || height < 1) {
      throw new Error('Invalid content bounds');
    }
    const dip = (v: number) => Math.round(v * sender.getZoomFactor());
    let pixels = { width: 0, height: 0 };
    const frameId = await manager.captureContent(id, stepId, async () => {
      const image = await sender.capturePage({ x: dip(x), y: dip(y), width: dip(width), height: dip(height) });
      if (image.isEmpty()) throw new Error('Empty content capture');
      const png = image.toPNG();
      // PNG IHDR stores physical dimensions, including high-DPI captures.
      pixels = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
      return png;
    });
    return { frameId, ...pixels };
  });
  ipc.handle('walkthrough:selectFrame', (_, sessionId: string, id: string, stepId: string, frameId: string) => {
    owned(sessionId, id);
    manager.selectFrame(id, stepId, frameId);
  });
  ipc.handle('walkthrough:freeze', (_, sessionId: string, id: string, stepId: string, frameId: string) => {
    owned(sessionId, id);
    manager.freeze(id, stepId, frameId);
  });
  ipc.handle('walkthrough:ink', (_, sessionId: string, id: string, stepId: string, frameId: string,
                                 action: InkStroke | 'undo' | 'clear', color?: string) => {
    owned(sessionId, id);
    manager.ink(id, stepId, frameId, action, color);
  });
  ipc.handle('walkthrough:fileIssue', async (_, sessionId: string, id: string, stepId: string, frameId: string,
                                             title: string, comment: string, mode?: CaseMode) => {
    owned(sessionId, id);
    const { issue, push, text, caseStepId } = await manager.fileIssue(id, stepId, frameId, title, comment, { owner, flatten }, 'user', mode);
    if (!push) return true;
    // Delivery failure must never invite a retry of an already filed bug.
    try {
      const result = await send(sessionId, text, {
        source: 'desktop', walkthrough: { walkthroughId: id, stepId, kind: mode ? 'case' : 'comment', mode, caseStepId },
      });
      if (result.deliveryStatus === 'retry_failed') throw new Error('Walkthrough delivery failed');
      return true;
    } catch (error) {
      logger.error(`[Walkthrough] Could not notify presenter about ${issue.planId}: ${error}`);
      return false;
    }
  });
  ipc.handle('walkthrough:answer', (_, sessionId: string, id: string, questionId: string, option: string) => {
    owned(sessionId, id);
    manager.answer(id, questionId, option);
  });
  ipc.handle('walkthrough:interject', async (_, sessionId: string, id: string, stepId: string | null,
    kind: InterjectionKind, input: string, mode?: CaseMode) => {
    owned(sessionId, id);
    await manager.interject(id, stepId, kind, input, async (text, walkthrough) => {
      const result = await send(sessionId, text, { source: 'desktop', walkthrough });
      if (result.deliveryStatus === 'retry_failed') throw new Error('Walkthrough delivery failed');
    }, mode);
  });
  ipc.handle('walkthrough:setViewedStep', (_, sessionId: string, id: string, stepId: string | null) => {
    owned(sessionId, id);
    if (stepId !== null && typeof stepId !== 'string') throw new Error('Invalid walkthrough step ID');
    manager.setViewedStep(id, stepId);
  });
  ipc.handle('walkthrough:skipRecap', (_, sessionId: string, id: string, stepId: string) => {
    owned(sessionId, id);
    return manager.skipRecap(id, stepId);
  });
  ipc.handle('walkthrough:setLayout', (_, sessionId: string, id: string, layout: WalkthroughLayout) => {
    owned(sessionId, id);
    if (!['frame', 'slides', 'sidebar'].includes(layout)) throw new Error('Invalid walkthrough layout');
    return manager.setLayout(id, layout);
  });
  ipc.handle('walkthrough:setStatus', (_, sessionId: string, id: string, status: WalkthroughStatus) => {
    owned(sessionId, id);
    if (!['running', 'paused', 'ended'].includes(status)) throw new Error('Invalid walkthrough status');
    return manager.setStatus(id, status);
  });
}
