/**
 * The inter-session directive text — one module, two delivery forms.
 *
 * The prepended form (per sender) and the injected form (static) must carry
 * the same guarantees: no interactive prompts, reply over the same wire,
 * visible standby state. Neither form may contain braces — the prepended path
 * travels through the sequence parser, which rewrites unrecognised groups.
 */

import { describe, expect, it } from 'vitest';
import {
  buildHelmMsgDirective,
  HELM_MSG_HOOK_RULES,
  HELM_REMOTE_HOOK_RULES,
} from '../src/session/intersession-directive';

describe('buildHelmMsgDirective (prepended form)', () => {

  it('adds the chat_send-only rule for a phone sender', () => {
    const directive = buildHelmMsgDirective('mobile:device-7');
    expect(directive).toContain('The user reads ONLY chat_send');
    expect(directive).toContain('Reply to EVERY message from the phone');
    expect(directive).not.toContain('session_send_text sessionId=');
  });

  it('routes desktop Chat replies into chat_send', () => {
    const directive = buildHelmMsgDirective('desktop', 'desktop');
    expect(directive).toContain('user through the desktop Chat pane');
    expect(directive).toContain('Reply to EVERY message from desktop Chat with chat_send');
    expect(directive).toContain('The reply appears in the desktop Chat pane');
    expect(directive).not.toContain('session_send_text sessionId=');
  });
});

describe('injected forms', () => {

  it('every form is brace-free — the sequence parser would rewrite them', () => {
    for (const text of [buildHelmMsgDirective('s'), buildHelmMsgDirective('mobile:d'), HELM_MSG_HOOK_RULES, HELM_REMOTE_HOOK_RULES]) {
      expect(text).not.toContain('{');
      expect(text).not.toContain('}');
    }
  });
});
