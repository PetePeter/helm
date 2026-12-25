import type { NotificationManager } from './notification-manager.js';
import type { ProfileRuntime } from './profile-runtime.js';
import type { PtyManager } from './pty-manager.js';
import { USER_CHOICE_WAIT_MS } from './choice-prompt-hold.js';
import { createHandoverNudge, HandoverDelivery, handoverLossNotice, type HandoverDeliveryOptions } from './handover-delivery.js';
import { deliverPromptSequenceToSession } from './sequence-delivery.js';

/** One profile's handover delivery. Every profile, admin included, gets it from here so that they cannot drift apart. */
export function createSessionHandoverDelivery(
  runtime: Pick<ProfileRuntime, 'sessionManager' | 'configLoader'>,
  ptyManager: PtyManager,
  notifications: Pick<NotificationManager, 'notifyLlmDirected'>,
  options: HandoverDeliveryOptions = {},
  verifyDelayMs = 4000,
): HandoverDelivery {
  const { sessionManager, configLoader } = runtime;
  return new HandoverDelivery(
    ptyManager,
    sessionManager,
    async (sessionId, text, onWaiting) => {
      await deliverPromptSequenceToSession({
        sessionId,
        text,
        ptyManager,
        sessionManager,
        configLoader,
        // A handover is a note for the session to READ: braces in it are text, never keys to press.
        literal: true,
        choicePrompt: { limitMs: USER_CHOICE_WAIT_MS, onWaiting },
        verifyDelivery: { label: 'handover', delayMs: verifyDelayMs, retrySubmit: true },
      });
    },
    (sessionId, reason, detail) => {
      const { title, body } = handoverLossNotice(sessionManager.getSession(sessionId)?.name ?? sessionId, reason, detail);
      notifications.notifyLlmDirected(sessionId, title, body);
    },
    { ...options, nudge: options.nudge ?? createHandoverNudge(ptyManager, sessionManager) },
  );
}
