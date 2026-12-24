import { executeSequenceString } from '../input/sequence-executor.js';
import { logger } from '../utils/logger.js';
import { ChoicePromptOpenError } from './choice-prompt-hold.js';
import { SUBMIT_SETTLE_DELAY_MS } from './delivery-context.js';
import { CliExitedError } from './startup-prompt-gate.js';
import type { SequenceListItem } from '../config/loader.js';

export interface InitialPromptConfig {
  initialPrompt?: SequenceListItem[];
  initialPromptDelay?: number;
  renameCommand?: string;
}

export function scheduleInitialPrompt(
  sessionId: string,
  config: InitialPromptConfig,
  writeToPty: (sessionId: string, data: string) => void | Promise<void>,
  deliverTextOrOnComplete?: ((sessionId: string, text: string) => Promise<void>) | (() => void),
  onComplete?: () => void,
  submitToPty?: (sessionId: string) => void | Promise<void>,
  waitForQuiet?: (sessionId: string) => Promise<unknown>,
  /** The CLI quit while a step was held: the rest is dropped and `onComplete` never runs. */
  onAborted?: (error: CliExitedError) => void,
  /** Runs one step, text through submit, apart from every other delivery to the session. */
  runExclusive: (task: () => Promise<void>) => Promise<void> = task => task(),
  /** Types the rename, then its second Enter; false when that was left out because no CLI is running. */
  deliverRename?: (sessionId: string, data: string, part: 'text' | 'enter') => Promise<boolean>,
): (() => void) | null {
  const { initialPrompt, initialPromptDelay = 2000 } = config;
  const promptItems = [...(initialPrompt ?? [])];

  const deliverText = onComplete
    ? (deliverTextOrOnComplete as ((sessionId: string, text: string) => Promise<void>) | undefined)
    : undefined;

  const complete = onComplete ?? (deliverTextOrOnComplete as (() => void) | undefined);
  const deliver = deliverText ?? (async (sid: string, text: string) => { await writeToPty(sid, text); });

  if (promptItems.length === 0 && !config.renameCommand) {
    return null;
  }

  let cancelled = false;
  /** A step waited its full time at an open prompt: the steps after it are skipped instead of waiting as long again. */
  let gaveUpAtPrompt = false;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  /** Only the bare shell is left, and it would run whatever came next. */
  const abortIfCliExited = (error: unknown): boolean => {
    if (!(error instanceof CliExitedError)) return false;
    if (!cancelled) {
      cancelled = true;
      logger.warn(`[InitialPrompt] Start-up of session ${sessionId} stopped: ${error.message}`);
      onAborted?.(error);
    }
    return true;
  };

  const executeItem = async (item: SequenceListItem) => {
    if (cancelled || !item.sequence || item.sequence.trim() === '') return;

    try {
      await executeSequenceString({
        sessionId,
        input: item.sequence,
        write: writeToPty,
        deliverText: deliver,
        submit: submitToPty,
        isCancelled: () => cancelled,
      });
    } catch (error) {
      if (abortIfCliExited(error)) return;
      if (error instanceof ChoicePromptOpenError) gaveUpAtPrompt = true;
      // A failing init sequence must not swallow completion: whatever the
      // caller queued behind the prompt (a context prompt, a scheduled task's
      // prompt) is the payload the session actually exists to receive.
      logger.warn(`[InitialPrompt] Item failed for session ${sessionId}: ${error}`);
    }
  };

  const execute = async () => {
    if (cancelled) return;

    // Rename goes FIRST, onto a guaranteed-empty composer, so the slash
    // command lands as its own line. Delivered after the prompt items it
    // glues onto a prompt ending in {NoSend} — the composer holds that
    // unsent text, and the rename's submit then sends one combined message
    // to the model instead of executing the command.
    const { renameCommand } = config;
    if (renameCommand) await runExclusive(async () => {
      if (cancelled) return;
      // And only onto a SETTLED screen: a SessionStart hook reply re-renders
      // the TUI mid-write, splitting the paste and submitting its tail as a
      // stray user message. waitForQuiet bounds itself and fails open.
      try {
        if (waitForQuiet) await waitForQuiet(sessionId);
        if (cancelled) return;
        logger.info(`[InitialPrompt] Sending rename command for session ${sessionId}`);
        if (deliverRename) {
          if (!await deliverRename(sessionId, renameCommand + '\r', 'text')) return;
        } else await deliver(sessionId, renameCommand + '\r');
        // Codex composers can swallow the submit that follows a paste (known
        // wedge): a second bare CR after a settle beat completes it, and is a
        // no-op for CLIs whose composer already submitted.
        await new Promise(resolve => setTimeout(resolve, SUBMIT_SETTLE_DELAY_MS));
        if (cancelled) return;
        if (deliverRename) await deliverRename(sessionId, '\r', 'enter');
        else await writeToPty(sessionId, '\r');
      } catch (error) {
        if (abortIfCliExited(error)) return;
        if (error instanceof ChoicePromptOpenError) gaveUpAtPrompt = true;
        // Like an init item, an optional rename must not strand the role prompt.
        logger.warn(`[InitialPrompt] Rename failed for session ${sessionId}: ${error}`);
      }
    });
    if (cancelled) return;

    if (promptItems.length > 0) {
      logger.info(`[InitialPrompt] Pre-loading ${promptItems.length} item(s) for session ${sessionId}`);

      for (const item of promptItems) {
        if (cancelled) break;
        if (gaveUpAtPrompt) {
          logger.warn(`[InitialPrompt] Remaining init items skipped for session ${sessionId}: a prompt stayed open`);
          break;
        }
        if (!item) continue;
        await runExclusive(() => executeItem(item));
      }
    }

    if (!cancelled) {
      logger.info(`[InitialPrompt] Complete for session ${sessionId}`);
      complete?.();
    }
  };

  timeoutId = setTimeout(execute, initialPromptDelay);

  return () => {
    cancelled = true;
    if (timeoutId) clearTimeout(timeoutId);
  };
}
