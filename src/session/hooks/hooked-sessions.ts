import type { SessionManager } from '../manager.js';
import type { StateDetector } from '../state-detector.js';
import type { SessionInfo } from '../../types/session.js';
import type { HooksInstalledFn } from './hook-capability.js';
import { cliTypeProvider } from './hook-providers.js';

/**
 * Keeps SessionInfo.hooked (and the StateDetector's copy) in step with each
 * session's CLI type: resolved from the on-disk hook install when the session
 * appears and again when its CLI type changes (a CLI switch).
 *
 * Resolution only ever upgrades: a hook event (HookTracker) is proof on its
 * own, so a disk read that says "not installed" never undoes it. Only a CLI
 * switch resets a session to unresolved before resolving the new type.
 *
 * SessionInfo.hooked is tri-state: undefined until the disk check answers.
 */
export function trackHookedSessions(
  sessionManager: SessionManager,
  stateDetector: StateDetector,
  hooksInstalled: HooksInstalledFn,
): void {
  const resolvedType = new Map<string, string>();

  const resolve = (sessionId: string, cliType: string): void => {
    resolvedType.set(sessionId, cliType);
    void hooksInstalled(cliType).then((installed) => {
      const session = sessionManager.getSession(sessionId);
      if (!session || session.cliType !== cliType) return;
      if (!installed) {
        if (session.hooked === undefined) sessionManager.updateSession(sessionId, { hooked: false });
        return;
      }
      stateDetector.setHooked(sessionId, true);
      if (!session.hooked) sessionManager.updateSession(sessionId, { hooked: true });
    });
  };

  const onSession = (session: SessionInfo): void => {
    const previous = resolvedType.get(session.id);
    if (previous === session.cliType) return;
    if (previous !== undefined && session.hooked !== undefined) {
      stateDetector.setHooked(session.id, false);
      // Keep-warm needs hooks; left on, it would only exempt the session from freezing.
      sessionManager.updateSession(session.id, { hooked: undefined, keepWarm: undefined });
    }
    resolve(session.id, session.cliType);
  };

  for (const session of sessionManager.getAllSessions()) onSession(session);
  sessionManager.on('session:added', onSession);
  sessionManager.on('session:updated', onSession);
  sessionManager.on('session:removed', ({ session }: { session: SessionInfo }) => resolvedType.delete(session.id));
}

/**
 * Whether a session's first prompt waits for its SessionStart hook. Until the
 * async disk check resolves, the CLI type's hook config (a mapped provider)
 * decides synchronously; once it resolves, `hooked` does. Never for Codex: it reports only with its first
 * turn, so the wait would always cost the whole startup window. Its idle sign releases the prompt.
 */
export function awaitsHookReady(
  session: Pick<SessionInfo, 'hooked'> | null | undefined,
  cliTypeEntry: Parameters<typeof cliTypeProvider>[0],
): boolean {
  if (!session || cliTypeProvider(cliTypeEntry) === 'codex') return false;
  return session.hooked ?? Boolean(cliTypeProvider(cliTypeEntry));
}

/** Whether a first prompt waits for the CLI's idle sign (codex-idle-sign.ts), which only Codex sends. */
export function awaitsIdleSign(cliTypeEntry: Parameters<typeof cliTypeProvider>[0]): boolean {
  return cliTypeProvider(cliTypeEntry) === 'codex';
}
