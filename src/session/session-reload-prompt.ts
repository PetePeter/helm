import type { SessionInfo } from '../types/session.js';
import { initialPromptFor } from '../config/initial-prompt-audience.js';
import type { ConfigLoader, SequenceListItem } from '../config/loader.js';
import { parseSubmitSuffix } from '../mcp/submit-suffix.js';
import { logger } from '../utils/logger.js';
import { fillTemplate, sessionTemplateValues } from '../config/template-placeholders.js';
import { scheduleInitialPrompt } from './initial-prompt.js';
import { CliExitedError } from './startup-prompt-gate.js';
import type { DeliveryContext, DeliveryGuard } from './delivery-context.js';
import { ChoicePromptHold, USER_CHOICE_WAIT_MS } from './choice-prompt-hold.js';
import { lostAtPromptReason } from './startup-prompt-routing.js';
import { deliveryLock } from './delivery-lock.js';
import { deliverPromptSequenceToSession } from './sequence-delivery.js';
import type { SessionManager } from './manager.js';
import type { PtyManager } from './pty-manager.js';

const SUBMIT_DELAY_MS = 200;

/** Shared startup and post-clear path: configured CLI prompt first, reload pointer after it settles. */
export interface SessionReloadPromptParams {
  sessionId: string;
  cliSessionName: string;
  isResume: boolean;
  cfg: ReturnType<ConfigLoader['getCliTypeEntry']> | undefined;
  ptyManager: PtyManager;
  sessionManager: SessionManager;
  configLoader?: ConfigLoader;
  contextText?: string;
  /** Deliver contextText with every brace as text (it carries untrusted data). */
  contextTextLiteral?: boolean;
  /** Let a caller hold the reload pointer until its delivery gate is ready. */
  armContextText?: (sessionId: string, text: string) => void;
  /** A factory role (unattended): gets only the mechanical initial-prompt items. */
  factoryRole?: boolean;
  contextDeliveryContext?: DeliveryContext;
  /** contextText is in the terminal, submitted. onPromptComplete only says its delivery started. Needs a configLoader. */
  onContextSubmitted?: () => void;
  onPromptComplete?: () => void;
  onPromptCancel?: (cancel: () => void) => void;
  /** The CLI quit while its start-up was held: neither the context nor onPromptComplete follows. */
  onPromptAborted?: () => void;
  fallbackCompleteDelayMs?: number;
  markRestored?: (sessionId: string) => void;
}

// SessionManager updates rows in place. A replacement with the same ID must
// never inherit a previous process's startup wait.
const pendingStartups = new WeakMap<SessionInfo, Promise<void>>();

/** Resolves once start-up input is through; rejects with CliExitedError when the CLI quit first. */
export function pendingStartup(session: SessionInfo): Promise<void> | undefined {
  return pendingStartups.get(session);
}

export const pendingRolePrompt = pendingStartup;

export function scheduleSessionReloadPrompt(params: SessionReloadPromptParams): void {
  // Shared with every held write, so a cancel also stops one already waiting at the gate.
  let cancelled = false;
  const isCancelled = () => cancelled;
  const registerCancel = (cancel: () => void) => params.onPromptCancel?.(() => { cancelled = true; cancel(); });
  /** Every write of the start-up waits at an open prompt, as deliverPromptSequenceToSession's do. An API tool asks nothing on screen. */
  const hold = params.cfg?.api ? undefined : new ChoicePromptHold({
    sessionId: params.sessionId,
    sessionName: params.sessionManager.getSession(params.sessionId)?.name ?? params.sessionId,
    readScreen: () => params.ptyManager.getTerminalViewport(params.sessionId),
    isAlive: () => params.ptyManager.has(params.sessionId),
    hasCliExited: () => params.ptyManager.hasCliLeftShell(params.sessionId),
    isShellBare: () => params.ptyManager.isShellBare(params.sessionId),
    isCancelled,
  }, { limitMs: USER_CHOICE_WAIT_MS });
  const guard: DeliveryGuard | undefined = hold && {
    check: async () => { await hold.beforeWrite(); },
    onTextWritten: () => {},
  };
  const deliveryOptions = { isCancelled, ...(guard ? { guard } : {}) };
  const deliverText = (sessionId: string, text: string): Promise<void> => {
    const maybeDeliver = (params.ptyManager as Partial<PtyManager>).deliverText;
    if (typeof maybeDeliver === 'function') {
      return maybeDeliver.call(params.ptyManager, sessionId, text, deliveryOptions);
    }
    params.ptyManager.write(sessionId, text, 'system');
    return Promise.resolve();
  };
  // Keys too (the rename's second Enter, {Down} in an init sequence): written raw, they would answer a
  // startup prompt. As a delivery's suffix they go out unframed, behind the same gate as text.
  const writeKeys = (sessionId: string, data: string): void | Promise<void> => {
    const maybeDeliver = (params.ptyManager as Partial<PtyManager>).deliverText;
    if (typeof maybeDeliver === 'function') {
      return maybeDeliver.call(params.ptyManager, sessionId, '', { ...deliveryOptions, submitSuffix: data });
    }
    params.ptyManager.write(sessionId, data, 'system');
  };
  const submit = async (sessionId: string): Promise<void> => {
    await new Promise<void>((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS));
    const submitSuffix = parseSubmitSuffix(params.cfg?.submitSuffix);
    const maybeDeliver = (params.ptyManager as Partial<PtyManager>).deliverText;
    if (typeof maybeDeliver === 'function') {
      return maybeDeliver.call(params.ptyManager, sessionId, '', { ...deliveryOptions, submitSuffix });
    }
    params.ptyManager.write(sessionId, submitSuffix, 'system');
  };
  // Rename delivery waits for PTY output to settle (see initial-prompt); a
  // test fake without the method skips the wait, same deal as deliverText.
  const waitForQuiet = async (sessionId: string): Promise<void> => {
    const maybeWait = (params.ptyManager as Partial<PtyManager>).waitForQuiet;
    if (typeof maybeWait === 'function') await maybeWait.call(params.ptyManager, sessionId);
  };

  // A CLI that quits before it ever turns paste mode on shows no other sign that only the shell is left,
  // and a start-up rename is the text that would be typed there on every such resume. Judged right before
  // the write, since the gate can hold it for a minute; the short wait first is for a CLI still starting.
  // Its second Enter is judged again: the CLI can quit in between.
  const deliverRename = async (sessionId: string, data: string, part: 'text' | 'enter'): Promise<boolean> => {
    const pty = params.ptyManager as Partial<PtyManager>;
    if (typeof pty.deliverText !== 'function' || typeof pty.isBracketedPasteEnabled !== 'function') {
      await (part === 'text' ? deliverText(sessionId, data) : writeKeys(sessionId, data));
      return true;
    }
    if (part === 'text') await pty.waitForBracketedPaste?.(sessionId);
    let skipped = false;
    const requireCli = () => {
      skipped = !isCancelled() && !params.ptyManager.isBracketedPasteEnabled(sessionId);
      if (skipped) throw new Error('paste mode is off');
    };
    try {
      await pty.deliverText(sessionId, part === 'text' ? data : '', {
        ...(part === 'enter' ? { submitSuffix: data } : {}),
        isCancelled,
        guard: {
          check: async () => {
            requireCli();
            // The CLI may have gone while the write waited.
            if (await hold?.beforeWrite()) requireCli();
          },
          onTextWritten: () => {},
        },
      });
    } catch (error) {
      if (!skipped) throw error;
      logger.info(`[InitialPrompt] Rename ${part === 'text' ? '' : 'Enter '}skipped for session ${sessionId}: paste mode is off, so no CLI is known to be running`);
      return false;
    }
    return true;
  };

  // Two texts held at the gate are released together: without the lock the rename joins another message.
  const runExclusive = (task: () => Promise<void>) => deliveryLock.run(params.sessionId, task);

  const promptConfig = resolveInitialPromptConfig(params.cfg, params.cliSessionName, params.factoryRole);
  if (params.isResume) {
    params.markRestored?.(params.sessionId);
    if (!promptConfig.renameCommand) return;
    const cancel = scheduleInitialPrompt(
      params.sessionId,
      {
        initialPromptDelay: promptConfig.initialPromptDelay,
        renameCommand: promptConfig.renameCommand,
      },
      writeKeys,
      (sid, text) => deliverText(sid, text),
      // Required: without a completion scheduleInitialPrompt takes the argument above for one and
      // writes the rename raw, past the startup-prompt gate.
      () => {},
      submit,
      waitForQuiet,
      undefined,
      runExclusive,
      deliverRename,
    );
    if (cancel) registerCancel(cancel);
    return;
  }

  // session:added listeners run in a microtask. Register before the initial
  // delay, and keep intake out of the composer through submit recovery.
  const session = params.cfg && !params.cfg.api && !params.armContextText
    ? params.sessionManager.getSession(params.sessionId) : null;
  const readyAt = Date.now() + (promptConfig.initialPromptDelay ?? 2000);
  let floorTimer: ReturnType<typeof setTimeout> | undefined;
  let finish: ((error?: CliExitedError) => void) | undefined;
  let settled: ((error?: CliExitedError) => void) | undefined;
  if (session) {
    const pending = new Promise<void>((resolve, reject) => {
      finish = (error) => {
        if (pendingStartups.get(session) === pending) pendingStartups.delete(session);
        if (error) reject(error);
        else resolve();
      };
    });
    pending.catch(() => undefined); // Often nobody waits on it.
    pendingStartups.set(session, pending);
    settled = (error) => {
      if (error) return finish!(error);
      // Empty init sequences skip scheduleInitialPrompt's timer. Preserve the
      // configured floor without changing when existing spawn callbacks run.
      const remaining = readyAt - Date.now();
      if (remaining > 0) floorTimer = setTimeout(() => finish!(), remaining);
      else finish!();
    };
  }
  const cancelWait = () => { clearTimeout(floorTimer); finish?.(); };
  const complete = buildPromptCompleteHandler(params, deliverText, isCancelled, settled);
  const onComplete = () => {
    complete?.();
    if (!params.contextText) settled?.();
  };
  const cancel = scheduleInitialPrompt(
    params.sessionId,
    promptConfig,
    writeKeys,
    (sid, text) => deliverText(sid, text),
    onComplete,
    submit,
    waitForQuiet,
    (error) => {
      if (params.contextText) reportLostContext(params, error);
      settled?.(error);
      params.onPromptAborted?.();
    },
    runExclusive,
    deliverRename,
  );

  if (cancel) {
    registerCancel(() => { cancel(); cancelWait(); });
  } else if (!complete) {
    settled?.();
    if (floorTimer) registerCancel(cancelWait);
  } else {
    const delay = params.fallbackCompleteDelayMs ?? 500;
    if (delay <= 0) {
      registerCancel(cancelWait);
      onComplete();
    } else {
      const timeout = setTimeout(onComplete, delay);
      registerCancel(() => { clearTimeout(timeout); cancelWait(); });
    }
  }
}

export function resolveInitialPromptConfig(
  cliEntry: ReturnType<ConfigLoader['getCliTypeEntry']> | undefined,
  cliSessionName: string,
  /** A factory role gets only the mechanical items (initial-prompt-audience.ts). */
  factoryRole = false,
): { initialPrompt?: SequenceListItem[]; initialPromptDelay?: number; renameCommand?: string } {
  if (!cliEntry) return {};
  const renameCommand = cliEntry.renameCommand && cliSessionName
    ? fillTemplate(cliEntry.renameCommand, sessionTemplateValues(cliSessionName))
    : undefined;
  return {
    initialPrompt: initialPromptFor(cliEntry.initialPrompt, factoryRole),
    initialPromptDelay: cliEntry.initialPromptDelay,
    renameCommand,
  };
}

/** Somebody waits for what the session was started for, so its loss at an open prompt is told, not only logged. */
function reportLostContext(params: SessionReloadPromptParams, error: unknown): void {
  const reason = lostAtPromptReason(error);
  if (reason) params.sessionManager.notifySessionContextLost?.(params.sessionId, reason);
}

function buildPromptCompleteHandler(
  params: SessionReloadPromptParams,
  deliverText: (sessionId: string, text: string) => Promise<void>,
  isCancelled: () => boolean,
  settled?: (error?: CliExitedError) => void,
): (() => void) | undefined {
  const contextText = typeof params.contextText === 'string' && params.contextText.length > 0
    ? params.contextText
    : undefined;
  const callbacks: Array<() => void> = [];
  const settleAfter = (error: unknown) => settled?.(error instanceof CliExitedError ? error : undefined);

  if (contextText) {
    callbacks.push(() => {
      if (params.armContextText) {
        params.armContextText(params.sessionId, contextText);
      } else if (params.configLoader) {
        const target = params.sessionManager.getSession(params.sessionId);
        const cliEntry = target ? params.configLoader.getCliTypeEntry(target.cliType) : undefined;
        const isCodex = cliEntry?.provider === 'codex' || cliEntry?.hooks?.provider === 'codex';
        void Promise.resolve(deliverPromptSequenceToSession({
          sessionId: params.sessionId,
          text: contextText,
          ...(params.contextTextLiteral ? { literal: true } : {}),
          ptyManager: params.ptyManager,
          sessionManager: params.sessionManager,
          configLoader: params.configLoader,
          isCancelled,
          ...(params.onContextSubmitted ? { onSubmitted: params.onContextSubmitted } : {}),
          ...(params.contextDeliveryContext ? { deliveryContext: params.contextDeliveryContext } : {}),
          verifyDelivery: {
            label: 'spawn initial prompt',
            ...(isCodex ? { requirePromptSubmit: true, retypeIfLost: true } : {}),
          },
        })).then(result => {
          if (!result) return;
          const writeLog = result.status === 'confirmed' || result.status === 'retry_confirmed'
            ? logger.info
            : logger.warn;
          writeLog(`[ConfiguredSessionSpawn] Initial prompt verification ${result.status} for ${params.sessionId}: ${result.detail}`);
        }).catch((error) => {
          // A session closed before its first prompt lands (a factory merge can do that) has nowhere to deliver it.
          logger.warn(`[ConfiguredSessionSpawn] Initial prompt for ${params.sessionId} not delivered: ${error}`);
          reportLostContext(params, error);
          return error;
        }).then(settleAfter);
      } else {
        void deliverText(params.sessionId, contextText).catch((error: unknown) => {
          logger.warn(`[ConfiguredSessionSpawn] Context for ${params.sessionId} not delivered: ${error}`);
          reportLostContext(params, error);
          return error;
        }).then(settleAfter);
      }
      logger.info(`[ConfiguredSessionSpawn] Context prompt delivered to ${params.sessionId} (${contextText.length} chars)`);
    });
  }

  if (params.onPromptComplete) callbacks.push(params.onPromptComplete);
  if (callbacks.length === 0) return undefined;
  return () => {
    for (const callback of callbacks) callback();
  };
}
