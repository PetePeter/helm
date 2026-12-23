/**
 * The Broadcast window with its real state, words, modal stack and keyboard bridge. Only the
 * preload calls are faked.
 *
 * @vitest-environment jsdom
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BroadcastPreview, BroadcastResult } from '../../../src/session/broadcast-service.js';
import BroadcastModal from '../../../renderer/components/modals/BroadcastModal.vue';
import { FOLLOW_UP_MS, resetBroadcast, useBroadcast } from '../../../renderer/composables/useBroadcast.js';
import { useModalKeyboardBridge } from '../../../renderer/composables/useModalKeyboardBridge.js';
import { useModalStack } from '../../../renderer/composables/useModalStack.js';
import { isAnyBridgeModalVisible } from '../../../renderer/stores/modal-bridge.js';

type Outcome = Partial<Pick<BroadcastResult, 'sent' | 'queued' | 'failed'>>;
const garden = { sessionId: 'a', name: 'Garden app' };
const login = { sessionId: 'b', name: 'Fix login' };

let wrapper: VueWrapper;
let preview: BroadcastPreview;
let previewError: string;
let sends: Array<{ requestId: string; text: string }>;
/** One per call, in order; the last one repeats. */
let answers: Array<Outcome | Error | { refused: string }>;

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const sendButton = () => $<HTMLButtonElement>('.broadcast-modal__send');
const closeButton = () => $<HTMLButtonElement>('.broadcast-modal__close')!;
const textBox = () => $<HTMLTextAreaElement>('.broadcast-modal__text')!;
const shown = () => $('.broadcast-modal')?.textContent ?? '';

async function type(text: string): Promise<void> {
  textBox().value = text;
  textBox().dispatchEvent(new Event('input'));
  await flushPromises();
}
/** Tab as the browser sends it: from the focused element, up through the window. */
function tab(shiftKey = false): Element | null {
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }));
  return document.activeElement;
}
async function press(button: HTMLElement | null): Promise<void> {
  button!.click();
  await flushPromises();
}
async function openWindow(): Promise<void> {
  useBroadcast().open();
  await flushPromises();
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  resetBroadcast();
  useModalStack().clear();
  sends = [];
  answers = [{ sent: [garden, login] }];
  previewError = '';
  preview = {
    recipients: [{ ...garden, kind: 'factoryManager' }, { ...login, kind: 'individual' }],
    skipped: { frozen: 2, notAiChat: 1 },
    skippedTotal: 3,
  };
  (window as unknown as { helm: unknown }).helm = {
    chat: {
      broadcastPreview: async () => previewError ? { ok: false, error: previewError } : { ok: true, ...preview },
      broadcastSend: async (input: { requestId: string; text: string }) => {
        sends.push(input);
        const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
        if (answer instanceof Error) throw answer;
        if ('refused' in answer) return { ok: false, error: answer.refused };
        return { ok: true, requestId: input.requestId, sent: [], queued: [], failed: [], skipped: {}, skippedTotal: 0, ...answer };
      },
    },
  };
  wrapper = mount(BroadcastModal, { attachTo: document.body });
  await openWindow();
});

afterEach(() => {
  wrapper.unmount();
  resetBroadcast();
  vi.useRealTimers();
  delete (window as unknown as { helm?: unknown }).helm;
});

describe('BroadcastModal', () => {
  it('shows who gets the notice, with the names on demand', async () => {
    expect(shown()).toContain('Goes to 2 sessions');
    expect(shown()).toContain('Skipped: 2 frozen, 1 shell');
    expect(shown()).not.toContain('Garden app');
    await press($('.broadcast-modal__names-toggle'));
    expect(shown()).toContain('Garden appFactory manager');
    expect(shown()).toContain('Fix loginSession');
  });

  it('sends only with text and at least one recipient', async () => {
    expect(sendButton()!.disabled).toBe(true);
    await type('  \n');
    expect(sendButton()!.disabled).toBe(true);
    await type('Restart at 18:00');
    expect(sendButton()!.disabled).toBe(false);
    expect(sendButton()!.textContent!.trim()).toBe('Send to 2');

    useBroadcast().close();
    preview = { recipients: [], skipped: {}, skippedTotal: 0 };
    await openWindow();
    await type('Restart at 18:00');
    expect(shown()).toContain('No sessions to send to');
    expect(sendButton()!.disabled).toBe(true);
    textBox().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    await flushPromises();
    expect(sends).toHaveLength(0);
  });

  it('follows a send that is not finished with the same request id until it is', async () => {
    answers = [
      { sent: [garden], queued: [{ ...login, reason: 'sending' }] },
      { sent: [garden], queued: [{ ...login, reason: 'sending' }] },
      { sent: [garden, login] },
    ];
    await type('Restart at 18:00');
    await press(sendButton());
    expect(shown()).toContain('1 still sending');
    expect(sendButton()!.disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(FOLLOW_UP_MS * 5);
    expect(sends).toHaveLength(3);
    expect(new Set(sends.map(send => send.requestId)).size).toBe(1);
    expect(shown()).toContain('Sent to 2 sessions');
    expect(sendButton()).toBeNull();
  });

  it('keeps following after a close and shows that send when reopened', async () => {
    answers = [{ queued: [{ ...garden, reason: 'sending' }] }, { sent: [garden] }];
    await type('Restart at 18:00');
    await press(sendButton());
    await press(closeButton());
    await openWindow();
    expect(textBox().value).toBe('Restart at 18:00');
    expect(shown()).toContain('1 still sending');
    await vi.advanceTimersByTimeAsync(FOLLOW_UP_MS);
    expect(shown()).toContain('Sent to 1 session');
  });

  it('reuses the request id when the answer was lost', async () => {
    answers = [new Error('channel closed'), { sent: [garden] }];
    await type('Restart at 18:00');
    await press(sendButton());
    expect(shown()).toContain('channel closed');
    expect(textBox().value).toBe('Restart at 18:00');
    expect(sendButton()!.textContent!.trim()).toBe('Try again');
    await press(sendButton());
    expect(sends[1]).toEqual(sends[0]);
    expect(shown()).toContain('Sent to 1 session');
  });

  it('reuses the request id after a lost answer when the text was changed and changed back', async () => {
    answers = [new Error('channel closed'), { sent: [garden] }];
    await type('Restart at 18:00');
    await press(sendButton());
    await type('Restart at 19:00');
    await type('Restart at 18:00');
    await press(sendButton());
    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual(sends[0]);
  });

  it('reuses the request id after a lost answer when another notice was sent in between', async () => {
    answers = [new Error('channel closed'), { sent: [garden] }];
    await type('Restart at 18:00');
    await press(sendButton());
    await type('Lunch at 12:00');
    await press(sendButton());
    await press(closeButton());
    await openWindow();
    await type('Restart at 18:00');
    await press(sendButton());
    expect(sends.map(send => send.text)).toEqual(['Restart at 18:00', 'Lunch at 12:00', 'Restart at 18:00']);
    expect(sends[2]!.requestId).toBe(sends[0]!.requestId);
    expect(sends[1]!.requestId).not.toBe(sends[0]!.requestId);
  });

  it('shows a send that ended while the window was closed, once', async () => {
    answers = [
      { queued: [{ ...garden, reason: 'sending' }, { ...login, reason: 'sending' }] },
      { sent: [garden], failed: [{ ...login, error: 'The session has closed' }] },
    ];
    await type('Restart at 18:00');
    await press(sendButton());
    await press(closeButton());
    await vi.advanceTimersByTimeAsync(FOLLOW_UP_MS);
    await openWindow();
    expect(shown()).toContain('Sent to 1 session');
    expect(shown()).toContain('Fix loginThe session has closed');
    expect(sendButton()).toBeNull();

    await press(closeButton());
    await openWindow();
    expect(shown()).not.toContain('Fix login');
    expect(textBox().value).toBe('');
  });

  it('keeps the text when every session left before the send', async () => {
    answers = [{}, { sent: [garden] }];
    await type('Restart at 18:00');
    preview = { recipients: [], skipped: {}, skippedTotal: 0 };
    await press(sendButton());
    expect(shown()).toContain('No sessions to send to');
    expect(textBox().readOnly).toBe(false);
    expect(sendButton()!.disabled).toBe(true);

    await press(closeButton());
    preview = { recipients: [{ ...garden, kind: 'individual' }], skipped: {}, skippedTotal: 0 };
    await openWindow();
    expect(textBox().value).toBe('Restart at 18:00');
    await press(sendButton());
    expect(sends[1]!.requestId).not.toBe(sends[0]!.requestId); // the first id is spent on nobody
    expect(shown()).toContain('Sent to 1 session');
  });

  it('keeps Tab moving past the disabled Send, in both directions', () => {
    expect(sendButton()!.disabled).toBe(true);
    expect(document.activeElement).toBe(textBox());
    expect(tab(true)).toBe(closeButton());
    expect(tab()).toBe(textBox());
  });

  it('keeps the focus in the window when the sessions are checked again', async () => {
    useBroadcast().close();
    previewError = 'no answer';
    await openWindow();
    expect(sendButton()!.textContent!.trim()).toBe('Try again');
    previewError = '';
    sendButton()!.focus();
    await press(sendButton());
    expect(shown()).toContain('Goes to 2 sessions');
    expect(document.activeElement).toBe(textBox());
  });

  it('keeps the id, and the text locked, when a follow-up fails after some sessions had it', async () => {
    answers = [{ sent: [garden], queued: [{ ...login, reason: 'sending' }] }, { refused: 'try later' }, { sent: [garden, login] }];
    await type('Restart at 18:00');
    await press(sendButton());
    await vi.advanceTimersByTimeAsync(FOLLOW_UP_MS);
    expect(shown()).toContain('try later');
    expect(textBox().readOnly).toBe(true);
    await press(sendButton());
    expect(new Set(sends.map(send => send.requestId)).size).toBe(1);
    expect(shown()).toContain('Sent to 2 sessions');
  });

  it('keeps the text when every session failed, and sends it again as a new request', async () => {
    answers = [{ failed: [{ ...garden, error: 'No longer a recipient: frozen' }] }, { sent: [garden] }];
    await type('Restart at 18:00');
    await press(sendButton());
    expect(shown()).toContain('Not sent to 1:');
    expect(shown()).toContain('Garden appNo longer a recipient: frozen');

    await press(closeButton());
    await openWindow();
    expect(textBox().value).toBe('Restart at 18:00');
    await press(sendButton());
    expect(sends[1]!.text).toBe(sends[0]!.text);
    expect(sends[1]!.requestId).not.toBe(sends[0]!.requestId);
  });

  it.each(['busy', 'unconfirmed'] as const)('offers no second send when one failed and one is %s', async reason => {
    answers = [{ failed: [{ ...garden, error: 'gone' }], queued: [{ ...login, reason }] }];
    await type('Restart at 18:00');
    await press(sendButton());
    expect(shown()).toContain('Garden app');
    expect(sendButton()).toBeNull();
    await vi.advanceTimersByTimeAsync(FOLLOW_UP_MS * 3);
    expect(sends).toHaveLength(1);
  });

  it('starts empty again after a finished send', async () => {
    await type('Restart at 18:00');
    await press(sendButton());
    await press(closeButton());
    await openWindow();
    expect(textBox().value).toBe('');
    expect(shown()).not.toContain('Sent to');
  });

  it('takes the input away from the terminal while open, and gives it back', async () => {
    expect(useModalStack().isOpen.value).toBe(true);
    expect(isAnyBridgeModalVisible()).toBe(true);
    expect(document.activeElement).toBe(textBox());

    const { handler } = useModalKeyboardBridge();
    expect(handler(new KeyboardEvent('keydown', { key: 'Enter' }))).toBe(false); // a new line in the box
    expect(handler(new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(true);
    await flushPromises();
    expect($('.broadcast-modal')).toBeNull();
    expect(useModalStack().isOpen.value).toBe(false);
    expect(isAnyBridgeModalVisible()).toBe(false);
  });

  it('works with the gamepad alone once there is text', async () => {
    await type('Restart at 18:00');
    const pad = (button: string) => useModalStack().handleInput(button);
    pad('DPadDown');
    expect(document.activeElement).toBe($('.broadcast-modal__names-toggle'));
    pad('DPadRight');
    pad('DPadRight');
    expect(document.activeElement).toBe(sendButton());
    pad('A');
    await flushPromises();
    expect(sends).toHaveLength(1);
    expect(document.activeElement).toBe(closeButton());
    pad('B');
    await flushPromises();
    expect($('.broadcast-modal')).toBeNull();
  });
});
