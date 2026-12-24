import { executeSequenceString } from '../src/input/sequence-executor.js';
import type { DeliveryContext } from '../src/session/delivery-context.js';
import { deliverBulkText, getPtyWriteOptions, parseSubmitSuffix, writePty } from './paste-handler.js';
import type { CheckedSend } from './checked-send.js';
import { state } from './state.js';
import { resolveCliTypeRecord } from './utils.js';

function getSubmitSuffix(sessionId: string): string {
  const session = state.sessions.find(s => s.id === sessionId);
  const configured = session ? resolveCliTypeRecord(session.cliType)?.submitSuffix : undefined;
  return configured ? parseSubmitSuffix(configured) : '\r';
}

/**
 * Execute command-aware prompt text for a renderer terminal session.
 *
 * Text chunks flow through the configured paste provider. {Send}, {Enter}, and
 * the implied final submit use the receiving CLI's configured submit suffix.
 */
export async function deliverPromptSequence(sessionId: string, input: string, options?: { deliveryContext?: DeliveryContext; checked?: CheckedSend }): Promise<void> {
  const deliveryContext = options?.deliveryContext ?? 'interactive';
  const checked = options?.checked;
  const ptyWriteOptions = getPtyWriteOptions(deliveryContext);
  await executeSequenceString({
    sessionId,
    input,
    write: (sid, data) => writePty(sid, data, ptyWriteOptions, checked),
    deliverText: (sid, text) => deliverBulkText(sid, text, { deliveryContext, checked }),
    submit: (sid) => writePty(sid, getSubmitSuffix(sid), ptyWriteOptions, checked),
  });
}
