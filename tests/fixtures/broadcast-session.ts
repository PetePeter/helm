/**
 * One session under the real broadcast service, delivery and PtyManager; only the PTY is scripted.
 * The importing test must mock `electron` and the logger.
 */
import { createBroadcastServices } from '../../src/electron/ipc/broadcast-handlers.js';
import { HelmSessionDeliveryService } from '../../src/mcp/services/helm-session-delivery-service.js';
import type { ParentProbe } from '../../src/session/process-parents.js';
import { PtyManager } from '../../src/session/pty-manager.js';
import type { SessionInfo } from '../../src/types/session.js';

export const SHELL_PID = 7;

export function buildBroadcastSession(
  onWrite: (data: string, print: (data: string) => void) => void = () => {},
  probe: Pick<ParentProbe, 'read'> = { read: async () => new Set([SHELL_PID]) },
) {
  const session: SessionInfo = { id: 's1', name: 'One', cliType: 'copilot', processId: 1 };
  const sessions = [session];
  const writes: string[] = [];
  let print: (data: string) => void = () => {};
  const ptyManager = new PtyManager({ spawn: () => ({
    pid: SHELL_PID, resize: () => {}, kill: () => {}, onExit: () => {},
    onData: (cb: (data: string) => void) => { print = cb; },
    write: (data: string) => { writes.push(data); onWrite(data, print); },
  }) as any });
  ptyManager.spawn({ sessionId: session.id, command: '' });
  print('\x1b[?2004h');
  const sessionManager = {
    getAllSessions: () => sessions,
    getSession: (id: string) => sessions.find(entry => entry.id === id) ?? null,
    updateSession: (_id: string, patch: Partial<SessionInfo>) => { Object.assign(session, patch); },
  };
  const configLoader = { getCliTypeEntry: () => ({ provider: 'copilot', submitSuffix: '\\r' }) };
  const delivery = new HelmSessionDeliveryService(sessionManager as any, ptyManager, configLoader as any);
  const service = createBroadcastServices({
    runtimeFor: () => ({ sessionManager, configLoader }) as any,
    serviceFor: () => delivery as any,
    ptyManager,
    journal: { findByOriginId: () => null } as any,
    chatBroker: { send: async () => {} } as any,
    probe,
  })('profile');
  return { service, session, sessions, sessionManager, ptyManager, writes, delivery, print: (data: string) => print(data) };
}
