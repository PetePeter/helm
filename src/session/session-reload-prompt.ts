import type { SessionInfo } from '../types/session.js';
import { initialPromptFor } from '../config/initial-prompt-audience.js';
import type { ConfigLoader, SequenceListItem } from '../config/loader.js';
import { parseSubmitSuffix } from '../mcp/submit-suffix.js';
import { logger } from '../utils/logger.js';
import { fillTemplate, sessionTemplateValues } from '../config/template-placeholders.js';
import { scheduleInitialPrompt } from './initial-prompt.js';
import type { DeliveryContext } from './delivery-context.js';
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
  skipInitialPrompt?: boolean;
  /** A factory role (unattended): gets only the mechanical initial-prompt items. */
  factoryRole?: boolean;
  contextDeliveryContext?: DeliveryContext;
  onPromptComplete?: () => void;
  onPromptCancel?: (cancel: () => void) => void;
  fallbackCompleteDelayMs?: number;
  markRestored?: (sessionId: string) => void;
}

// SessionManager updates rows in place. A replacement with the same ID must
// never inherit a previous process's startup wait.
const pendingStartups = new WeakMap<SessionInfo, Promise<void>>();

export function pendingStartup(session: SessionInfo): Promise<void> | undefined {
  return pendingStartups.get(session);
}

export const pendingRolePrompt = pendingStartup;

export function scheduleSessionReloadPrompt(params: SessionReloadPromptParams): void {
  const deliverText = (sessionId: string, text: string): Promise<void> => {
    const maybeDeliver = (params.ptyManager as Partial<PtyManager>).deliverText;
    if (typeof maybeDeliver === 'function') {
      return maybeDeliver.call(params.ptyManager, sessionId, text);
    }
    params.ptyManager.write(sessionId, text, 'system');
    return Promise.resolve();
  };
  const submit = async (sessionId: string): Promise<void> => {
    await new Promise<void>((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS));
    const submitSuffix = parseSubmitSuffix(params.cfg?.submitSuffix);
    const maybeDeliver = (params.ptyManager as Partial<PtyManager>).deliverText;
    if (typeof maybeDeliver === 'function') {
      return maybeDeliver.call(params.ptyManager, sessionId, '', { submitSuffix });
    }
    params.ptyManager.write(sessionId, submitSuffix, 'system');
  };
  // Rename delivery waits for PTY output to settle (see initial-prompt); a
  // test fake without the method skips the wait, same deal as deliverText.
  const waitForQuiet = async (sessionId: string): Promise<void> => {
    const maybeWait = (params.ptyManager as Partial<PtyManager>).waitForQuiet;
    if (typeof maybeWait === 'function') await maybeWait.call(params.ptyManager, sessionId);
  };

  const resolvedPrompt = resolveInitialPromptConfig(params.cfg, params.cliSessionName, params.factoryRole);
  const promptConfig = params.skipInitialPrompt ? { ...resolvedPrompt, initialPrompt: undefined } : resolvedPrompt;
  if (params.isResume) {
    params.markRestored?.(params.sessionId);
    if (!promptConfig.renameCommand) return;
    const cancel = scheduleInitialPrompt(
      params.sessionId,
      {
        initialPromptDelay: promptConfig.initialPromptDelay,
        renameCommand: promptConfig.renameCommand,
      },
      (sid, data) => params.ptyManager.write(sid, data, 'system'),
      (sid, text) => deliverText(sid, text),
      undefined,
      submit,
      waitForQuiet,
    );
    if (cancel) params.onPromptCancel?.(cancel);
    return;
  }

  // session:added listeners run in a microtask. Register before the initial
  // delay, and keep intake out of the composer through submit recovery.
  const session = params.cfg && !params.cfg.api && !params.armContextText
    ? params.sessionManager.getSession(params.sessionId) : null;
  const readyAt = Date.now() + (promptConfig.initialPromptDelay ?? 2000);
  let floorTimer: ReturnType<typeof setTimeout> | undefined;
  let finish: (() => void) | undefined;
  let settled: (() => void) | undefined;
  if (session) {
    const pending = new Promise<void>(resolve => {
      finish = () => {
        if (pendingStartups.get(session) === pending) pendingStartups.delete(session);
        resolve();
      };
    });
    pendingStartups.set(session, pending);
    settled = () => {
      // Empty init sequences skip scheduleInitialPrompt's timer. Preserve the
      // configured floor without changing when existing spawn callbacks run.
      const remaining = readyAt - Date.now();
      if (remaining > 0) floorTimer = setTimeout(finish!, remaining);
      else finish!();
    };
  }
  const cancelWait = () => { clearTimeout(floorTimer); finish?.(); };
  const complete = buildPromptCompleteHandler(params, deliverText, settled);
  const onComplete = () => {
    complete?.();
    if (!params.contextText) settled?.();
  };
  const cancel = scheduleInitialPrompt(
    params.sessionId,
    promptConfig,
    (sid, data) => params.ptyManager.write(sid, data, 'system'),
    (sid, text) => deliverText(sid, text),
    onComplete,
    submit,
    waitForQuiet,
  );

  if (cancel) {
    params.onPromptCancel?.(() => { cancel(); cancelWait(); });
  } else if (!complete) {
    settled?.();
    if (floorTimer) params.onPromptCancel?.(cancelWait);
  } else {
    const delay = params.fallbackCompleteDelayMs ?? 500;
    if (delay <= 0) onComplete();
    else {
      const timeout = setTimeout(onComplete, delay);
      params.onPromptCancel?.(() => { clearTimeout(timeout); cancelWait(); });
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

function buildPromptCompleteHandler(
  params: SessionReloadPromptParams,
  deliverText: (sessionId: string, text: string) => Promise<void>,
  settled?: () => void,
): (() => void) | undefined {
  const contextText = typeof params.contextText === 'string' && params.contextText.length > 0
    ? params.contextText
    : undefined;
  const callbacks: Array<() => void> = [];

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
          ...(params.contextDeliveryContext ? { deliveryContext: params.contextDeliveryContext } : {}),
          verifyDelivery: {
            label: 'spawn initial prompt',
            ...(isCodex ? { requirePromptSubmit: true } : {}),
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
        }).finally(settled);
      } else {
        void deliverText(params.sessionId, contextText).finally(settled);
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
