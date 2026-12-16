/**
 * Tracks terminals coming back from a grid window to the main window.
 *
 * Main announces a placement change and then answers the request that caused it,
 * so by the time `gridPullToMain()` resolves the renderer already knows an
 * adoption is under way. A navigation that asked for the session waits on that
 * adoption rather than racing it; this is a module of its own so the navigation
 * store and the bootstrap can share it without importing each other.
 */

const inFlight = new Map<string, Promise<void>>();

export function trackReturn(sessionId: string, adoption: Promise<void>): Promise<void> {
  const tracked = adoption.catch((error) => {
    console.error(`[Grid] Failed to adopt returned session ${sessionId}:`, error);
  }).finally(() => {
    if (inFlight.get(sessionId) === tracked) inFlight.delete(sessionId);
  });
  inFlight.set(sessionId, tracked);
  return tracked;
}

/** Resolves when the session's terminal is back in the main window (immediately if none is returning). */
export function whenReturned(sessionId: string): Promise<void> {
  return inFlight.get(sessionId) ?? Promise.resolve();
}
