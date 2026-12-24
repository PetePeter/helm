/**
 * Borrows one session's terminal from the TerminalManager for a view outside the
 * terminal pane, and gives it back on every way out: another session, a move to a
 * grid window, or the view going away.
 */
import { onBeforeUnmount, ref, watch, type Ref } from 'vue';
import { whenReturned } from '../grid/grid-return.js';
import { getTerminalManager } from '../runtime/terminal-provider.js';
import { state } from '../state.js';

export function useGuestTerminal(sessionId: () => string, host: Ref<HTMLElement | null>) {
  /** False once it is known that the session has no terminal in this window. */
  const present = ref(true);
  let release: (() => void) | null = null;
  let turn = 0;

  function giveBack(): void {
    turn++;
    release?.();
    release = null;
  }

  // Both, because main marks the session before it announces the grid that holds it.
  const inGrid = (): boolean => state.gridNumbers.has(sessionId()) || state.gridSessions.has(sessionId());

  watch([sessionId, host, inGrid], async ([id, element, away]) => {
    giveBack();
    if (!element || away) return;
    const mine = turn;
    // A terminal on its way back from a grid is rebuilt with its full history; do not get ahead of that.
    await whenReturned(id);
    if (mine !== turn) return;
    present.value = true;
    release = getTerminalManager()?.showElsewhere(id, element, (value) => { present.value = value; }) ?? null;
  }, { immediate: true, flush: 'post' });

  onBeforeUnmount(giveBack);

  function focus(): void {
    getTerminalManager()?.getSession(sessionId())?.view.focus();
  }

  return { present, focus };
}
