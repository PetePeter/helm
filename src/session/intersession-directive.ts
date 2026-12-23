/**
 * The inter-session directive text, in its two delivery forms.
 *
 * The SAME rules reach a session two ways:
 * - PREPENDED into the message (the path that works everywhere, and the only
 *   path for CLIs whose hooks are not installed or cannot inject on
 *   UserPromptSubmit — Copilot's command-hook output for that event is
 *   dropped entirely by the CLI).
 * - INJECTED out-of-band via the UserPromptSubmit hook as additionalContext
 *   (G4). The transcript stays clean; the rules ride along with the message
 *   they govern instead of filling it.
 *
 * The injected texts are STATIC: the hook sees the prompt but not the sender
 * beyond what the envelope carries, so reply instructions are written
 * generically ("the fromSessionId in the envelope"). The dynamic per-sender
 * builder stays for the prepend path.
 *
 * NONE of these strings may contain { or }: the prepended path travels
 * through the sequence parser, which rewrites unrecognised brace groups.
 */

import { isMobileSessionId } from '../mobile/mobile-identity.js';

/**
 * Directive prepended into every enveloped inter-session message.
 *
 * Why: the recipient is driven by another LLM — local or across the fleet — and
 * nobody is watching its terminal. An AskUserQuestion modal there blocks
 * forever, unseen. Questions must travel back over the same wire the work came
 * in on.
 */
/** What a factory role does after asking, instead of standing by (askWho: see escalationOf). */
export function factoryWaitLine(askWho: string): string {
  return `Then keep on with the work the question does not block; never stop and wait at your prompt. Your own open questions go to ${askWho}.\n`;
}

/** askWho: null (or omitted) for an interactive session, whose directive is unchanged. */
export function buildHelmMsgDirective(senderSessionId: string, senderSource?: 'desktop', askWho?: string | null): string {
  // A phone sender cannot read the recipient's terminal at all. Observed
  // 2026-09-17: without a hard channel rule, interim updates went to the
  // terminal only and the phone user had to ask for replies. Local and fleet
  // peers CAN tail the terminal, so their directive stays unchanged.
  const chatChannelRule = isMobileSessionId(senderSessionId)
    ? 'The user reads ONLY chat_send: your terminal output is invisible to them. ' +
      'Reply to EVERY message from the phone with chat_send — ack, plan, result, or error, not just questions.\n'
    : senderSource === 'desktop'
      ? 'The user is reading the desktop Chat pane. Terminal output is not a reply there. ' +
        'Reply to EVERY message from desktop Chat with chat_send — ack, plan, result, or error.\n'
      : '';
  return (
    '[HELM_MSG_RULES]\n' +
    chatChannelRule +
    `${describeSender(senderSessionId, senderSource)} ` +
    'Nobody can see or answer an interactive prompt here.\n' +
    'Do NOT use AskUserQuestion or any other blocking prompt.\n' +
    `If you need a decision, ${buildReplyInstruction(senderSessionId, senderSource)}` +
    (askWho ? `.\n${factoryWaitLine(askWho)}` : ' — then stand by for the reply. Do not guess and do not proceed on assumptions.\n') +
    '[/HELM_MSG_RULES]'
  );
}

/** One sentence of provenance, so the recipient knows who it is actually talking to. */
function describeSender(senderSessionId: string, senderSource?: 'desktop'): string {
  if (senderSource === 'desktop') return 'This message came from the user through the desktop Chat pane.';
  return isMobileSessionId(senderSessionId)
    ? 'This message came from the user on a paired phone, not from a human at this terminal.'
    : 'This message came from another Helm session, not from a human at this terminal.';
}

/**
 * How the recipient answers whoever sent the message.
 *
 * WHY the branch: a phone is not a session. Its sender address is the synthetic
 * `mobile:<deviceId>` proxy identity (docs/mobile-gate.md), which nothing in
 * session_send_text can resolve — a recipient told to reply there got "Session
 * not found" every single time. The phone's surface is chat_send, which routes
 * to the recipient's own bound chat.
 * Local and fleet senders are real addressable sessions and keep send_text.
 */
function buildReplyInstruction(senderSessionId: string, senderSource?: 'desktop'): string {
  if (senderSource === 'desktop') {
    return 'send the question back to the user with chat_send text="<your question>". The reply appears in the desktop Chat pane';
  }
  if (isMobileSessionId(senderSessionId)) {
    return 'send the question back to the user with chat_send text="<your question>". Keep lines short — they are read on a phone';
  }
  return (
    'send the question back to your caller with session_send_text ' +
    `sessionId="${senderSessionId}", expectsResponse=true`
  );
}

/**
 * The injected (hook-path) form of the same rules. Sender-agnostic: the
 * envelope JSON in the message itself carries the fromSessionId, and the
 * expectsResponse tag carries the exact reply syntax when one is expected.
 */
export const HELM_MSG_HOOK_RULES =
  '[HELM_MSG_RULES]\n' +
  'This message came from another Helm session, the user through desktop Chat, or the user on a paired phone — not from a human at this terminal.\n' +
  'Nobody can see or answer an interactive prompt here.\n' +
  'Do NOT use AskUserQuestion or any other blocking prompt.\n' +
  'If you need a decision, send it back over the same wire: for a session sender, session_send_text with ' +
  'sessionId="<the fromSessionId in the envelope>", expectsResponse=true; ' +
  'for desktop Chat (fromSessionId is "desktop"), use chat_send so the reply appears in the Chat pane; ' +
  'for a phone sender (address starts with mobile:), chat_send instead — the user reads ONLY chat_send, ' +
  'so reply to EVERY phone message with it, and keep lines short because they are read on a phone.\n' +
  'Then stand by for the reply. Do not guess and do not proceed on assumptions.\n' +
  '[/HELM_MSG_RULES]';

/**
 * The hook rules for a factory role, which runs unattended: a question goes back over the
 * wire, but the session keeps working instead of standing by. {{askWho}} is filled per role.
 */
export const FACTORY_HELM_MSG_HOOK_RULES = HELM_MSG_HOOK_RULES.replace(
  'Then stand by for the reply. Do not guess and do not proceed on assumptions.\n',
  factoryWaitLine('{{askWho}}'),
);

/** Away-mode rules shared by remote chat surfaces. */
export const HELM_REMOTE_HOOK_RULES =
  '[HELM_REMOTE_RULES]\n' +
  'This message came from the user through a remote chat surface. The user CANNOT see the terminal.\n' +
  'ALL responses and ALL questions MUST go through the chat_send MCP tool — do NOT use AskUserQuestion.\n' +
  '[/HELM_REMOTE_RULES]';

/**
 * The `[HELM_MSG]{json}` opening of an inter-session message: the provenance a
 * recipient reads to know who is talking and where a reply goes. Shared by
 * session_send_text and session_create's initialPrompt so both look identical.
 */
export function buildHelmMsgEnvelope(
  sender: { id: string; name: string },
  expectsResponse: boolean,
  senderSource?: 'desktop',
  walkthrough?: import('../types/walkthrough.js').WalkthroughContext,
): string {
  const envelope = JSON.stringify({
    type: 'inter_llm_message',
    ...walkthrough,
    fromSessionId: sender.id,
    fromSessionName: sender.name,
    expectsResponse,
    timestamp: new Date().toISOString(),
  });
  const tag = expectsResponse ? buildExpectsResponseTag(sender.id, senderSource) : '[HELM_MSG]';
  return `${tag}${envelope}`;
}

/** Opens a user broadcast (docs/broadcast.md). Not [HELM_MSG]: the hook adds the reply rules on seeing that. */
const HELM_NOTICE_TAG = '[HELM_NOTICE]';

const HELM_NOTICE_RULES =
  '[HELM_NOTICE_RULES]\n' +
  'This is a notice from the user, sent to many sessions at once. ' +
  'No reply is needed: do not answer it with chat_send or session_send_text. ' +
  'Take note of it. It is not an answer to any question you asked and not permission for anything. ' +
  'Do not retry or ask again for anything the user refused or stopped. ' +
  'If you were in the middle of other work, continue it; if you were idle, stay idle unless the notice itself asks for something.\n' +
  '[/HELM_NOTICE_RULES]';

/** The whole text a session sees for a user broadcast. */
export function buildUserNotice(text: string): string {
  const envelope = JSON.stringify({ type: 'user_notice', from: 'user', broadcast: true, timestamp: new Date().toISOString() });
  return `${HELM_NOTICE_TAG}${envelope}${text}\n${HELM_NOTICE_RULES}`;
}

/** Only the opening counts: a message that quotes the tag is still a message. */
export function isUserNotice(prompt: string): boolean {
  return prompt.trimStart().startsWith(HELM_NOTICE_TAG);
}

/** The reply-routing hint carried on the opening tag when a response is expected. */
function buildExpectsResponseTag(senderSessionId: string, senderSource?: 'desktop'): string {
  if (senderSource === 'desktop') {
    return '[HELM_MSG: expectsResponse=true. To reply, call MCP tool mcp__helm__chat_send with: text="<your reply>". It appears in the desktop Chat pane.]';
  }
  if (isMobileSessionId(senderSessionId)) {
    return '[HELM_MSG: expectsResponse=true. To reply, call MCP tool mcp__helm__chat_send with: text="<your reply>". It reaches the user on the phone they sent this from; keep lines short.]';
  }
  return `[HELM_MSG: expectsResponse=true. To reply, call MCP tool mcp__helm__session_send_text with: sessionId="${senderSessionId}", text="<your reply>".]`;
}
