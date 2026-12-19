import { watch } from 'vue';
import type { SessionView } from '../../src/types/session.js';

export interface SessionViewMemoryDeps {
  activeSessionId: () => string | null | undefined;
  /** The pane currently in front, or null when neither chat nor terminal shows. */
  currentView: () => SessionView | null;
  /** The view saved for a session, falling back to its role's default (managers open in chat). */
  preferredView: (sessionId: string) => SessionView | undefined;
  show: (view: SessionView) => void;
  save: (sessionId: string, view: SessionView) => void;
}

/**
 * Chat and Terminal share one dock tab group, so the tab in front is global.
 * This gives each session its own: selecting a session brings its saved view
 * forward, and switching the tab while on a session saves it for that session.
 */
export function useSessionViewMemory(deps: SessionViewMemoryDeps): void {
  watch(deps.activeSessionId, (sessionId) => {
    if (!sessionId) return;
    const view = deps.preferredView(sessionId);
    if (view && view !== deps.currentView()) deps.show(view);
  });

  // Runs after the session watcher in the same flush, so a view applied on a
  // switch is saved against the new session — a no-op when it was already saved.
  watch(deps.currentView, (view) => {
    const sessionId = deps.activeSessionId();
    if (sessionId && view && view !== deps.preferredView(sessionId)) deps.save(sessionId, view);
  });
}
