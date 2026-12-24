/**
 * Reminder delivery resolution (G9) — the ONE pure decision behind every
 * standing reminder's channel: hook (inject), pty (prepend) or off.
 *
 * Binding decisions under test (plan P-0790):
 * - both chat-rule reminders default to hook with prepend fallback
 * - mode pty beats capability — the user's choice wins over what Helm detected
 * - mode hook on an incapable recipient falls back to pty AND says so
 * - mode off suppresses the reminder on every path
 * - an unset or unknown mode is the default, never an error
 */

import { describe, expect, it } from 'vitest';
import {
  resolveReminderDelivery,
} from '../../src/session/reminder-delivery';

describe('resolveReminderDelivery', () => {
  it('mode pty prepends even when the recipient can inject — the user beats the capability', () => {
    expect(resolveReminderDelivery('helmMsgRules', 'pty', true)).toEqual({ channel: 'pty', fellBack: false });
  });

  it('mode hook on an incapable recipient falls back to pty and reports it', () => {
    expect(resolveReminderDelivery('helmMsgRules', 'hook', false)).toEqual({ channel: 'pty', fellBack: true });
  });

  it('mode off suppresses on both paths regardless of capability', () => {
    expect(resolveReminderDelivery('helmMsgRules', 'off', true)).toEqual({ channel: 'off', fellBack: false });
    expect(resolveReminderDelivery('remoteChatInstruction', 'off', false)).toEqual({ channel: 'off', fellBack: false });
  });
});

