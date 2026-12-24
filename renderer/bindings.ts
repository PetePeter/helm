/**
 * Config-driven binding dispatch.
 *
 * Resolves CLI-specific bindings for the active session.
 */

import { state } from './state.js';
import { logEvent } from './utils.js';
import { parseSequence, formatSequencePreview } from '../src/input/sequence-parser.js';
import { executeSequenceString, keyToPtySequence, comboToPtySequence } from '../src/input/sequence-executor.js';
import type { Binding } from '../src/config/loader.js';
import { getTerminalManager } from './runtime/terminal-provider.js';
import type { CheckedSend } from './checked-send.js';
import { deliverBulkText, writePty } from './paste-handler.js';
import { configClient, keyboardClient, terminalClient, toolsClient } from './ipc/clients.js';
import { createVoiceTalkHolds } from './voice/voice-talk-binding.js';
import { useVoiceCall } from './composables/useVoiceCall.js';

/**
 * What a binding acts on. The main window acts on its active terminal; a grid
 * window acts on the tile that holds the keyboard. The resolver and the action
 * switch below are shared, only the target differs.
 */
export interface BindingTarget {
  /** The session whose PTY a binding writes to; null when nothing is focused. */
  sessionId: string | null;
  scroll(direction: 'up' | 'down', lines: number): void;
  /**
   * Voice-to-Helm (`voice-talk`, `voice-call`) and the context menu are main-window
   * UI: the microphone, the call and the menu overlay live there. A grid skips them.
   */
  mainWindowActions: boolean;
}

function mainWindowTarget(): BindingTarget {
  const tm = getTerminalManager();
  return {
    sessionId: tm?.getActiveSessionId() ?? null,
    scroll: (direction, lines) => {
      const activeId = tm?.getActiveSessionId();
      const session = activeId ? tm?.getSession(activeId) : undefined;
      session?.view.scroll(direction, lines);
    },
    mainWindowActions: true,
  };
}

function executeScroll(binding: { direction: string; lines?: number }, target: BindingTarget): void {
  target.scroll(binding.direction === 'up' ? 'up' : 'down', binding.lines ?? 5);
  logEvent(`Scroll: ${binding.direction}`);
}

const heldKeys = new Map<string, string[]>();
const ptyRoutedHolds = new Set<string>();
const voiceTalkHolds = createVoiceTalkHolds({
  startTalk: () => useVoiceCall().startTalk(),
  stopTalk: () => useVoiceCall().stopTalk(),
});

/**
 * End a held `voice-talk`. Called ahead of any focus gating: a talk started on
 * the terminal must still send when the button is released elsewhere.
 */
export function releaseVoiceTalk(button: string): boolean {
  return voiceTalkHolds.release(button);
}

export function keyToPtyEscape(key: string): string {
  return keyToPtySequence(key) ?? key;
}

export function comboToPtyEscape(keys: string[]): string {
  return comboToPtySequence(keys) ?? keys.join('');
}

export async function initConfigCache(): Promise<void> {
  try {
    // Rebuild rather than patch: a tool moved to "None" (or whose profile was
    // deleted) resolves to null and must lose its stale entry.
    const cache: typeof state.cliBindingsCache = {};
    for (const cliType of state.cliTypes) {
      const bindings = await configClient.configGetBindings(cliType);
      if (bindings) cache[cliType] = bindings;
    }
    state.cliBindingsCache = cache;

    try {
      const tools = await toolsClient.toolsGetAll();
      state.cliToolsCache = tools?.cliTypes ?? {};
    } catch (err) {
      console.warn('[Renderer] Failed to cache tools:', err);
    }

    console.log('[Renderer] Cached CLI bindings for:', Object.keys(state.cliBindingsCache));
  } catch (error) {
    console.error('[Renderer] Failed to init config cache:', error);
  }
}

/** The binding a session's CLI type gives a button, from the one cache every window loads. */
function resolveCliBinding(sessionId: string, button: string): Binding | null {
  const session = state.sessions.find(s => s.id === sessionId);
  if (!session) return null;
  return state.cliBindingsCache[session.cliType]?.[button] ?? null;
}

export function processConfigBinding(button: string): void {
  if (!state.activeSessionId) return;
  const binding = resolveCliBinding(state.activeSessionId, button);
  if (binding) void executeCliBinding(button, binding, mainWindowTarget());
}

/**
 * A button on a specific session: the grid's focused tile. Same resolver and
 * same actions as the main window, aimed at that session instead of the main
 * terminal manager's active one. `scroll` is how this window scrolls the tile.
 */
export function processBindingForSession(
  sessionId: string,
  button: string,
  scroll: BindingTarget['scroll'],
): void {
  const binding = resolveCliBinding(sessionId, button);
  if (binding) void executeCliBinding(button, binding, { sessionId, scroll, mainWindowActions: false });
}

export function processConfigRelease(button: string): void {
  if (ptyRoutedHolds.has(button)) {
    ptyRoutedHolds.delete(button);
    heldKeys.delete(button);
    return;
  }
  const keys = heldKeys.get(button);
  if (keys) {
    keyboardClient.keyboardComboUp(keys);
    heldKeys.delete(button);
  }
}

export function releaseAllHeldKeys(): void {
  voiceTalkHolds.releaseAll();
  for (const [button, keys] of heldKeys) {
    if (!ptyRoutedHolds.has(button)) keyboardClient.keyboardComboUp(keys);
  }
  heldKeys.clear();
  ptyRoutedHolds.clear();
}

async function executeCliBinding(button: string, binding: Binding, target: BindingTarget): Promise<void> {
  const action: string = binding.action;
  try {
    switch (binding.action) {
      case 'keyboard': {
        if (!binding.sequence || typeof binding.sequence !== 'string') {
          console.warn(`[Renderer] Keyboard binding for ${button} missing sequence`);
          break;
        }
        if (!target.sessionId || !terminalClient.ptyWrite) {
          console.warn('[Renderer] executeSequence — no active terminal');
          break;
        }
        await executeSequenceForSession(target.sessionId, binding.sequence);
        break;
      }
      case 'voice': {
        if (!binding.key) {
          console.warn(`[Renderer] Voice binding for ${button} missing key`);
          break;
        }
        const keys = binding.key.split('+').map((k: string) => k.trim()).filter(Boolean);
        if (keys.length === 0) break;

        const activeId = target.sessionId;
        const usePty = activeId && binding.target === 'terminal' && terminalClient.ptyWrite;

        if (binding.mode === 'hold') {
          if (usePty) {
            const esc = keys.length === 1 ? keyToPtyEscape(keys[0]) : comboToPtyEscape(keys);
            await terminalClient.ptyWrite(activeId!, esc);
            ptyRoutedHolds.add(button);
            heldKeys.set(button, keys);
            logEvent(`Voice hold→PTY: ${binding.key}`);
          } else {
            await keyboardClient.keyboardComboDown(keys);
            heldKeys.set(button, keys);
            logEvent(`Voice hold→OS: ${binding.key}`);
          }
        } else {
          if (usePty) {
            const esc = keys.length === 1 ? keyToPtyEscape(keys[0]) : comboToPtyEscape(keys);
            await terminalClient.ptyWrite(activeId!, esc);
            logEvent(`Voice tap→PTY: ${binding.key}`);
          } else {
            if (keys.length === 1) await keyboardClient.keyboardKeyTap(keys[0]);
            else await keyboardClient.keyboardSendKeyCombo(keys);
            logEvent(`Voice tap→OS: ${binding.key}`);
          }
        }
        break;
      }
      case 'voice-talk':
        if (!target.mainWindowActions) { console.warn(`[Renderer] ${binding.action} binding for ${button} only works in the main window`); break; }
        voiceTalkHolds.press(button);
        break;
      case 'voice-call':
        if (!target.mainWindowActions) { console.warn(`[Renderer] ${binding.action} binding for ${button} only works in the main window`); break; }
        void useVoiceCall().toggleCall();
        break;
      case 'scroll':
        executeScroll(binding, target);
        break;
      case 'context-menu': {
        if (!target.mainWindowActions) { console.warn(`[Renderer] ${binding.action} binding for ${button} only works in the main window`); break; }
        const { showContextMenu } = await import('./stores/modal-bridge.js');
        const tm = getTerminalManager();
        if (tm) showContextMenu(state.activeSessionId || '');
        break;
      }
      default:
        console.warn(`[Renderer] Unknown CLI action: ${action}`);
    }
  } catch (error) {
    console.error(`[Renderer] CLI binding failed for ${button}:`, error);
  }
}

/** A check that fails counts as an open prompt: the keys go out, but Helm adds no Enter it cannot vouch for. */
async function isPromptOpen(sessionId: string): Promise<boolean> {
  try {
    return await terminalClient.ptyIsPromptOpen(sessionId);
  } catch (error) {
    console.warn(`[Renderer] No Enter added for ${sessionId}: could not check for an open prompt`, error);
    return true;
  }
}

/** `checked`: refused at an open prompt, by a thrown SendRefusedError. A gamepad binding goes to one unchecked. */
export async function executeSequenceForSession(sessionId: string, input: string, checked?: CheckedSend): Promise<void> {
  if (!terminalClient.ptyWrite) {
    console.warn('[Renderer] executeSequenceForSession — ptyWrite not available');
    return;
  }

  const actions = parseSequence(input);
  logEvent(`Seq[${sessionId.slice(0, 8)}]: ${formatSequencePreview(actions)}`);

  await executeSequenceString({
    sessionId,
    input,
    write: (sid, data) => writePty(sid, data, undefined, checked),
    deliverText: (sid, text) => (checked ? deliverBulkText(sid, text, { checked }) : deliverBulkText(sid, text)),
    isPromptOpen: () => isPromptOpen(sessionId),
  });
}

export async function executeSequence(input: string): Promise<void> {
  const tm = getTerminalManager();
  const activeId = tm?.getActiveSessionId();
  if (!activeId || !terminalClient.ptyWrite) {
    console.warn('[Renderer] executeSequence — no active terminal');
    return;
  }
  await executeSequenceForSession(activeId, input);
}
