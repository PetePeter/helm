import { readFile } from 'node:fs/promises';
import type { IpcMain } from 'electron';
import type { WalkthroughManager } from '../../session/walkthrough-manager.js';
import type { InterjectionKind, WalkthroughContext, WalkthroughLayout, WalkthroughStatus } from '../../types/walkthrough.js';

interface Dependencies {
  ipc: Pick<IpcMain, 'handle'>;
  manager: WalkthroughManager;
  send: (sessionId: string, text: string, options: { source: 'desktop'; walkthrough: WalkthroughContext }) => Promise<{ deliveryStatus: string }>;
  hasSession: (sessionId: string) => boolean;
}

export function registerWalkthroughHandlers({ ipc, manager, hasSession, send }: Dependencies): void {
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
  ipc.handle('walkthrough:interject', async (_, sessionId: string, id: string, stepId: string | null,
    kind: InterjectionKind, input: string) => {
    owned(sessionId, id);
    await manager.interject(id, stepId, kind, input, async text => {
      const result = await send(sessionId, text, { source: 'desktop', walkthrough: { walkthroughId: id, stepId, kind } });
      if (result.deliveryStatus === 'retry_failed') throw new Error('Walkthrough delivery failed');
    });
  });
  ipc.handle('walkthrough:setViewedStep', (_, sessionId: string, id: string, stepId: string | null) => {
    owned(sessionId, id);
    if (stepId !== null && typeof stepId !== 'string') throw new Error('Invalid walkthrough step ID');
    manager.setViewedStep(id, stepId);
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
