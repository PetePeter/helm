/**
 * Terminal key registration — binds the terminal handler set to a window's
 * lifecycle and supplies its collaborators.
 *
 * Replaces `useKeyboardRelay` / `setupKeyboardRelay`, which owned a
 * capture-phase `document` listener of its own. Ownership now sits with the
 * keyboard router; this composable only says what the terminal can do and when.
 */

import { onMounted, onUnmounted, ref } from 'vue';
import { createTerminalKeyHandlers } from '../keyboard/handlers/terminal-keys.js';
import { registerKeyHandler, type KeyHandler } from '../keyboard/router.js';
import { isKeyboardModalOpen } from '../keyboard/install.js';
import { deliverBulkText } from '../paste-handler.js';
import { terminalClient } from '../ipc/clients.js';
import { useEscProtection } from './useEscProtection.js';
import { useHandover } from './useHandover.js';

export interface TerminalKeysOptions {
  getActiveSessionId: () => string | null;
  /** Reads the persisted setting. Async, so the answer is cached for the key path. */
  getEscProtectionEnabled?: () => Promise<boolean>;
  renameSession?: (sessionId: string) => void;
  clearNotifications?: (sessionId: string) => void;
  /**
   * Serve only a terminal shown inside this element, over a panel that otherwise
   * blocks the terminal keys (the plan editor). Undefined is the window's own terminal.
   */
  host?: () => HTMLElement | null;
}

/** The keys xterm cannot do alone, for a terminal on top of a panel. A real modal above it still wins. */
function boundToHost(handlers: KeyHandler[], host: () => HTMLElement | null, getSessionId: () => string | null): KeyHandler[] {
  return handlers
    .filter(({ id }) => id === 'terminal-escape' || id === 'terminal-paste')
    .map((handler) => ({
      id: `${handler.id}-hosted`,
      scope: 'modal',
      claims: ({ event }) => event.target instanceof Node && !!host()?.contains(event.target)
        && getSessionId() !== null && !isKeyboardModalOpen(),
      handle: (ctx) => handler.handle({ ...ctx, activeSessionId: getSessionId() }),
    }));
}

export function useTerminalKeys(options: TerminalKeysOptions): void {
  const unregisters: Array<() => void> = [];
  const escProtection = useEscProtection();
  const handover = useHandover();

  // The setting lives behind async IPC but the key path must answer
  // synchronously, so it is cached and refreshed after every Escape. A toggle
  // therefore takes effect on the press after the one that observed it.
  const escProtectionEnabled = ref(true);

  async function refreshEscProtection(): Promise<void> {
    if (!options.getEscProtectionEnabled) return;
    try {
      escProtectionEnabled.value = await options.getEscProtectionEnabled();
    } catch (error) {
      console.error('[Keyboard] Failed to read ESC protection setting:', error);
      escProtectionEnabled.value = true;
    }
  }

  // A compacting session waiting on its handover takes no keys: PTY input
  // resets the silence the paste waits on. The handlers still consume the key.
  function writePty(sessionId: string, data: string): void {
    if (handover.isPending(sessionId)) return;
    void terminalClient.ptyWrite(sessionId, data);
    if (data === '\x1b') void refreshEscProtection();
  }

  const handlers = createTerminalKeyHandlers({
    writePty,
    deliverText: async (sessionId, text) => {
      if (!handover.isPending(sessionId)) await deliverBulkText(sessionId, text);
    },
    readClipboardText: () => navigator.clipboard.readText(),
    // Nothing to protect while the Escape would be dropped anyway.
    isEscProtectionArmed: () => escProtectionEnabled.value && !handover.isPending(options.getActiveSessionId()),
    openEscProtection: (sessionId) => escProtection.openProtection(
      sessionId,
      () => writePty(sessionId, '\x1b'),
    ),
    renameSession: options.renameSession,
    clearNotifications: options.clearNotifications,
  });
  const active = options.host ? boundToHost(handlers, options.host, options.getActiveSessionId) : handlers;
  for (const handler of active) unregisters.push(registerKeyHandler(handler));

  onMounted(() => { void refreshEscProtection(); });

  onUnmounted(() => {
    for (const unregister of unregisters.splice(0)) unregister();
  });
}
