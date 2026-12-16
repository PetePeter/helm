import type { ActivationResult } from './stores/navigation.js';

export interface DockSessionNavigation {
  isChatPaneActive: () => boolean;
  activateSession: (sessionId: string) => ActivationResult;
  syncSidebarToSession: (sessionId: string) => void;
  navigateToSession: (sessionId: string) => ActivationResult | Promise<ActivationResult>;
  /** The session's terminal is in a grid window. */
  isInGrid: (sessionId: string) => boolean;
  /** Bring a grid-held session's terminal back to main; false when main refuses. */
  returnFromGrid: (sessionId: string) => Promise<boolean>;
}

/** Preserve Chat as the user's current workspace when selecting another session. */
export function selectSessionFromDock(
  sessionId: string,
  navigation: DockSessionNavigation,
): ActivationResult | Promise<ActivationResult> {
  if (!navigation.isChatPaneActive()) return navigation.navigateToSession(sessionId);

  // Picking a grid-held session pulls it back to the main terminal, as the list does;
  // only then is it selected here, with Chat still the active pane.
  if (navigation.isInGrid(sessionId)) {
    return navigation.returnFromGrid(sessionId).then((returned): ActivationResult => {
      if (!returned) return { kind: 'unavailable', sessionId };
      const result = navigation.activateSession(sessionId);
      if (result.kind === 'local-terminal') navigation.syncSidebarToSession(sessionId);
      return result;
    });
  }

  const result = navigation.activateSession(sessionId);
  if (result.kind === 'local-terminal') {
    navigation.syncSidebarToSession(sessionId);
  }
  return result;
}
