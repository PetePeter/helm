/**
 * DesktopVoiceBridge — the desktop speaker as one more ChatBridge. Only the
 * operator's chat_send messages are voiced; everything else is declined so a
 * normal session's chat_send never talks out of the desktop.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { DesktopVoiceBridge, type OperatorReply } from '../src/voice/desktop-voice-bridge';

let operatorId: string | null;
let replies: OperatorReply[];
let bridge: DesktopVoiceBridge;

beforeEach(() => {
  operatorId = 'op-1';
  replies = [];
  bridge = new DesktopVoiceBridge({
    getOperatorId: () => operatorId,
    emitReply: (reply) => replies.push(reply),
  });
});

describe('DesktopVoiceBridge', () => {
  it('declines messages from any other session', async () => {
    const result = await bridge.sendToSession({ sessionId: 'worker', text: 'hi' });

    expect(result.sent).toBe(false);
    expect(replies).toEqual([]);
  });

  it('does not echo a desktop-originated chat turn back into the desktop voice surface', async () => {
    const result = await bridge.sendToSession({
      sessionId: 'op-1',
      text: 'A desktop message',
      source: 'desktop',
      originId: 'desktop:t1',
    });

    expect(result.sent).toBe(false);
    expect(replies).toEqual([]);
  });
});
