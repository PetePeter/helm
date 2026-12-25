/** @vitest-environment jsdom */

import { createPinia } from 'pinia';
import { markRaw } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatJournalEntry } from '../../../src/mobile/mobile-chat-journal.js';
import WalkthroughWindow from '../../../renderer/components/WalkthroughWindow.vue';
import ChatPane from '../../../renderer/components/dock/ChatPane.vue';
import DockPane from '../../../renderer/components/dock/DockPane.vue';
import { appState } from '../../../renderer/stores/app.js';
import { useChatStore } from '../../../renderer/stores/chat.js';
import { contextMenu } from '../../../renderer/stores/modal-bridge.js';
import * as chatView from '../../../renderer/chat-view.js';
import { MAX_ATTACHMENT_BYTES } from '../../../src/session/artifact-attachment-manager.js';

function filePasteEvent(...files: File[]): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  const items = files.map(file => ({ kind: 'file', type: file.type, getAsFile: () => file }));
  Object.defineProperty(event, 'clipboardData', { value: { files, items } });
  return event;
}

function fileItemPasteEvent(file: File): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  const item = { kind: 'file', type: file.type, getAsFile: () => file };
  Object.defineProperty(event, 'clipboardData', { value: { files: [], items: [item] } });
  return event;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// The real functions, observable: splitChatLinks runs once per message render.
vi.mock('../../../renderer/chat-view.js', { spy: true });

describe('ChatPane', () => {
  let wrapper: VueWrapper | null;
  let history: ReturnType<typeof vi.fn>;
  let chatSend: ReturnType<typeof vi.fn>;
  let chatAttachmentUpload: ReturnType<typeof vi.fn>;
  let chatEntryListeners: Set<(entry: ChatJournalEntry) => void>;
  let scrollToDescriptor: PropertyDescriptor | undefined;
  let innerHeightDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    wrapper = null;
    chatEntryListeners = new Set();
    scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
    innerHeightDescriptor = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
    contextMenu.visible = false;
    contextMenu.mode = 'terminal';
    contextMenu.selectedText = '';
    contextMenu.hasSelection = false;
    contextMenu.sourceSessionId = '';
    contextMenu.position = null;
    appState.sessions = [
      { id: 'one', name: 'First', cliType: 'codex', processId: 1 },
      { id: 'two', name: 'Second', cliType: 'claude', processId: 2 },
      { id: 'agent', name: 'Subagent', cliType: 'codex', processId: 3, subagentOf: 'one' },
    ];
    appState.activeSessionId = 'one';

    chatSend = vi.fn(async () => ({ ok: true }));
    chatAttachmentUpload = vi.fn(async () => ({
      artifactId: 'chat-files',
      attachmentId: 'pasted-file',
      filename: 'screen.png',
      mimeType: 'image/png',
      sizeBytes: 5,
      filePath: 'C:/app-data/artifact-attachments/screen.png',
    }));

    const entries = new Map<string, ChatJournalEntry[]>([
      ['one', [{ seq: 1, record: { sessionId: 'one', sessionName: 'First', text: 'first thread', at: 1_700_000_000_000 } }]],
      ['two', [{ seq: 2, record: { sessionId: 'two', sessionName: 'Second', text: 'second thread', at: 1_700_000_001_000 } }]],
    ]);
    history = vi.fn(async (sessionId: string) => entries.get(sessionId) ?? []);
    (window as unknown as { helm: unknown }).helm = {
      chat: {
        chatHistory: history,
        chatSend,
        onChatEntry: (listener: (entry: ChatJournalEntry) => void) => {
          chatEntryListeners.add(listener);
          return () => chatEntryListeners.delete(listener);
        },
      },
      artifacts: { artifactChatAttachmentUpload: chatAttachmentUpload },
    };
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    contextMenu.visible = false;
    window.getSelection()?.removeAllRanges();
    appState.activeSessionId = null;
    appState.sessions = [];
    if (scrollToDescriptor) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollToDescriptor);
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
    if (innerHeightDescriptor) Object.defineProperty(window, 'innerHeight', innerHeightDescriptor);
  });

  it('loads and sends only the presenter chat in a detached walkthrough', async () => {
    const sessions = [...appState.sessions];
    Object.assign(window.helm!, {
      tools: { toolsGetAll: async () => ({ cliTypes: {} }) },
      events: { onSessionUpdated: () => () => {}, onSessionRemoved: () => () => {} },
      walkthrough: { onWalkthroughChanged: () => () => {}, walkthroughList: async () => [] },
    });
    vi.stubGlobal('sessionStore', { load: async () => sessions });
    try {
      wrapper = mount(WalkthroughWindow, { props: { sessionId: 'two' }, global: { plugins: [createPinia()] } });
      await flushPromises();
      expect(wrapper.get('.chat-pane__thread').text()).toContain('second thread');
      expect(history).not.toHaveBeenCalledWith('one');
      await wrapper.get('.chat-pane__input').setValue('review');
      await wrapper.get('.chat-pane__composer').trigger('submit');
      await flushPromises();
      expect(chatSend).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'two', text: 'review' }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows the active top-level session thread and follows active-session changes', async () => {
    wrapper = mount(ChatPane, { global: { plugins: [createPinia()] } });
    await flushPromises();

    expect(wrapper.get('.chat-pane__context-main strong').text()).toBe('First');
    expect(wrapper.get('.chat-pane__thread').text()).toContain('first thread');
    expect(history).not.toHaveBeenCalledWith('agent');

    appState.activeSessionId = 'two';
    await flushPromises();

    expect(wrapper.get('.chat-pane__context-main strong').text()).toBe('Second');
    expect(wrapper.get('.chat-pane__thread').text()).toContain('second thread');
    expect(wrapper.get('.chat-pane__thread').text()).not.toContain('first thread');

    appState.activeSessionId = 'agent';
    await flushPromises();

    expect(wrapper.find('.chat-pane__conversation').exists()).toBe(false);
    expect(wrapper.text()).toContain('Select a session from the sidebar to view its chat.');
  });

  it('allows another send while the earlier message is still sending', async () => {
    const finishFirst = deferred<{ ok: true }>();
    const finishSecond = deferred<{ ok: true }>();
    chatSend
      .mockImplementationOnce(() => finishFirst.promise)
      .mockImplementationOnce(() => finishSecond.promise);
    wrapper = mount(ChatPane, { global: { plugins: [createPinia()] } });
    await flushPromises();

    const input = wrapper.get('.chat-pane__input');
    const composer = wrapper.get('.chat-pane__composer');
    const sendButton = wrapper.get('.chat-pane__composer button[type="submit"]');
    await input.setValue('first message');
    await composer.trigger('submit');
    await nextTick();
    expect(chatSend).toHaveBeenCalledTimes(1);

    await input.setValue('second message');
    expect((sendButton.element as HTMLButtonElement).disabled).toBe(false);
    await composer.trigger('submit');
    await nextTick();

    const chat = useChatStore();
    expect(chat.messagesFor('one').filter(message => message.status).map(message => ({ text: message.record.text, status: message.status }))).toEqual([
      { text: 'first message', status: 'sending' },
      { text: 'second message', status: 'sending' },
    ]);
    expect(chatSend).toHaveBeenCalledTimes(1);

    finishFirst.resolve({ ok: true });
    await flushPromises();
    expect(chatSend).toHaveBeenCalledTimes(2);
    expect(chatSend).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'one', text: 'second message' }));
    expect(chat.messagesFor('one').filter(message => message.status).map(message => message.status)).toEqual(['sent', 'sending']);

    finishSecond.resolve({ ok: true });
    await flushPromises();
    expect(chat.messagesFor('one').filter(message => message.status).map(message => message.status)).toEqual(['sent', 'sent']);
  });

  it('keeps Send disabled for an empty draft and a frozen session', async () => {
    wrapper = mount(ChatPane, { global: { plugins: [createPinia()] } });
    await flushPromises();

    const input = wrapper.get('.chat-pane__input');
    const sendButton = wrapper.get('.chat-pane__composer button[type="submit"]');
    expect((sendButton.element as HTMLButtonElement).disabled).toBe(true);

    await input.setValue('pending prompt');
    expect((sendButton.element as HTMLButtonElement).disabled).toBe(false);
    appState.sessions = appState.sessions.map(session => session.id === 'one' ? { ...session, frozen: true } : session);
    await nextTick();
    expect((sendButton.element as HTMLButtonElement).disabled).toBe(true);
  });

  it('renders Failed with retry and then Sent without a journal echo', async () => {
    chatSend
      .mockResolvedValueOnce({ ok: false, error: 'session refused the message' })
      .mockResolvedValueOnce({ ok: true });
    wrapper = mount(ChatPane, { global: { plugins: [createPinia()] } });
    await flushPromises();

    await wrapper.get('.chat-pane__input').setValue('retry this message');
    await wrapper.get('.chat-pane__composer').trigger('submit');
    await flushPromises();

    const failedMessage = wrapper.findAll('.chat-pane__message').find(message =>
      message.text().includes('retry this message'));
    expect(failedMessage?.text()).toContain('Failed · retry');
    await failedMessage!.get('button[type="button"]').trigger('click');
    await flushPromises();

    const retriedMessage = wrapper.findAll('.chat-pane__message').find(message =>
      message.text().includes('retry this message'));
    expect(retriedMessage?.text()).toContain('Sent');
    const retriedOriginId = useChatStore().messagesFor('one')
      .find(message => message.record.text === 'retry this message')?.record.originId;
    expect(useChatStore().journalEntriesFor('one').some(entry => entry.record.originId === retriedOriginId)).toBe(false);
  });

  it('marks only the visible Chat thread read and counts replies while the pane is inactive', async () => {
    const pinia = createPinia();
    wrapper = mount(DockPane, {
      attachTo: document.body,
      props: { paneId: 'chat', active: false, focused: false, focusRequestId: 0, component: markRaw(ChatPane) },
      global: { plugins: [pinia] },
    });
    await flushPromises();
    const chat = useChatStore(pinia);

    const emit = (seq: number, text: string) => {
      const entry: ChatJournalEntry = {
        seq,
        record: { sessionId: 'one', sessionName: 'First', text, at: seq * 1000 },
      };
      for (const listener of chatEntryListeners) listener(entry);
    };

    emit(3, 'first unread reply');
    await flushPromises();
    expect(chat.unreadCountFor('one')).toBe(1);

    await wrapper.setProps({ active: true });
    await flushPromises();
    expect(chat.unreadCountFor('one')).toBe(0);

    await wrapper.setProps({ active: false });
    emit(4, 'second unread reply');
    await flushPromises();
    expect(chat.unreadCountFor('one')).toBe(1);
  });

  it('uploads a pasted image as a Chat file attachment and sends its stored path', async () => {
    let finishUpload!: (attachment: {
      artifactId: string;
      attachmentId: string;
      filename: string;
      mimeType: string;
      sizeBytes: number;
      filePath: string;
    }) => void;
    chatAttachmentUpload.mockImplementation(() => new Promise(resolve => { finishUpload = resolve; }));
    const pinia = createPinia();
    wrapper = mount(ChatPane, { global: { plugins: [pinia] } });
    await flushPromises();

    const file = new File(['abcde'], 'screen.png', { type: 'image/png' });
    await wrapper.get('.chat-pane__input').setValue('inspect this image');
    const event = fileItemPasteEvent(file);
    wrapper.get('.chat-pane__input').element.dispatchEvent(event);
    await nextTick();
    await flushPromises();

    expect(event.defaultPrevented).toBe(true);
    expect((wrapper.get('.chat-pane__composer button[type="submit"]').element as HTMLButtonElement).disabled).toBe(true);
    expect(wrapper.get('.chat-pane__paste-uploading').text()).toContain('screen.png');
    expect(chatAttachmentUpload).toHaveBeenCalledWith('one', expect.objectContaining({
      filename: 'screen.png',
      contentType: 'image/png',
    }));
    const request = chatAttachmentUpload.mock.calls[0][1] as { contentBase64: string };
    expect(atob(request.contentBase64)).toBe('abcde');

    finishUpload({
      artifactId: 'chat-files',
      attachmentId: 'pasted-file',
      filename: 'screen.png',
      mimeType: 'image/png',
      sizeBytes: 5,
      filePath: 'C:/app-data/artifact-attachments/screen.png',
    });
    await flushPromises();

    expect(wrapper.get('.chat-pane__selected-file').text()).toContain('screen.png');
    expect(wrapper.get('.chat-pane__selected-file').text()).toContain('5 B');
    await wrapper.get('.chat-pane__composer').trigger('submit');
    await flushPromises();
    expect(chatSend).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'one',
      filePath: 'C:/app-data/artifact-attachments/screen.png',
    }));
  });

  it('shows an upload error without blocking a text-only send', async () => {
    chatAttachmentUpload.mockRejectedValue(new Error('disk full'));
    wrapper = mount(ChatPane, { global: { plugins: [createPinia()] } });
    await flushPromises();
    await wrapper.get('.chat-pane__input').setValue('send even though the file failed');

    wrapper.get('.chat-pane__input').element.dispatchEvent(filePasteEvent(
      new File(['bytes'], 'report.pdf', { type: 'application/pdf' }),
    ));
    await flushPromises();

    expect(wrapper.get('.chat-pane__paste-error').text()).toContain('disk full');
    expect((wrapper.get('.chat-pane__composer button[type="submit"]').element as HTMLButtonElement).disabled).toBe(false);
    await wrapper.get('.chat-pane__composer').trigger('submit');
    await flushPromises();
    expect(chatSend).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'one',
      text: 'send even though the file failed',
    }));
  });

  it('shows an inline error and skips upload when a pasted file exceeds the attachment cap', async () => {
    wrapper = mount(ChatPane, { global: { plugins: [createPinia()] } });
    await flushPromises();

    const file = new File([new Uint8Array(MAX_ATTACHMENT_BYTES + 1)], 'large.bin', { type: 'application/octet-stream' });
    wrapper.get('.chat-pane__input').element.dispatchEvent(filePasteEvent(file));
    await flushPromises();

    expect(chatAttachmentUpload).not.toHaveBeenCalled();
    expect(wrapper.get('.chat-pane__paste-error').text()).toContain('10MB');
  });

  it('leaves plain Enter for a newline and sends on Ctrl+Enter', async () => {
    wrapper = mount(ChatPane, { global: { plugins: [createPinia()] } });
    await flushPromises();

    const composer = wrapper.get('.chat-pane__input');
    await composer.setValue('send this');
    const plainEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    composer.element.dispatchEvent(plainEnter);
    expect(plainEnter.defaultPrevented).toBe(false);
    expect((composer.element as HTMLTextAreaElement).value).toBe('send this');

    const ctrlEnter = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    composer.element.dispatchEvent(ctrlEnter);
    await flushPromises();
    expect(ctrlEnter.defaultPrevented).toBe(true);
    expect((composer.element as HTMLTextAreaElement).value).toBe('');
    expect(wrapper.findAll('.chat-pane__text').map(node => node.text())).toContain('send this');
  });

  describe('typing in a long, busy chat', () => {
    const renderedTexts = () => vi.mocked(chatView.splitChatLinks).mock.calls.map(([text]) => text);
    const input = () => wrapper!.get('.chat-pane__input').element as HTMLTextAreaElement;

    function emitReply(seq: number, sessionId: string): void {
      for (const listener of chatEntryListeners) {
        listener({ seq, record: { sessionId, sessionName: sessionId, text: `reply ${seq}`, at: seq } });
      }
    }

    beforeEach(async () => {
      history.mockImplementation(async (sessionId: string) => Array.from({ length: 50 }, (_, index) => ({
        seq: index + 1,
        record: { sessionId, sessionName: sessionId, text: `${sessionId} ${index}`, at: index },
      })));
      wrapper = mount(ChatPane, {
        attachTo: document.body,
        props: { paneActive: true },
        global: { plugins: [createPinia()] },
      });
      await flushPromises();
      input().focus();
      vi.mocked(chatView.splitChatLinks).mockClear();
    });

    it('does not render any message again for a key', async () => {
      await wrapper!.get('.chat-pane__input').setValue('h');
      await wrapper!.get('.chat-pane__input').setValue('he');
      expect(renderedTexts()).toEqual([]);
    });

    it('renders only the new message when one arrives, and none when sessions update', async () => {
      emitReply(100, 'one');
      await flushPromises();
      expect(renderedTexts()).toEqual(['reply 100']);

      emitReply(101, 'two');
      appState.sessions = appState.sessions.map(session => ({ ...session }));
      await flushPromises();
      expect(renderedTexts()).toEqual(['reply 100']);
    });

    it('keeps focus and text while messages, session updates and a pending send come in', async () => {
      chatSend.mockReturnValueOnce(new Promise(() => {}));
      await wrapper!.get('.chat-pane__input').setValue('sent');
      await wrapper!.get('.chat-pane__composer').trigger('submit');
      await wrapper!.get('.chat-pane__input').setValue('half a sent');
      emitReply(100, 'one');
      appState.sessions = appState.sessions.map(session => ({ ...session }));
      await flushPromises();
      expect(document.activeElement).toBe(input());
      expect(input().value).toBe('half a sent');
    });

    it('renders a message again when its delivery state changes', async () => {
      const delivery = deferred<{ ok: false; error: string }>();
      chatSend.mockReturnValueOnce(delivery.promise);
      await wrapper!.get('.chat-pane__input').setValue('mine');
      await wrapper!.get('.chat-pane__composer').trigger('submit');
      const last = () => wrapper!.findAll('.chat-pane__message').at(-1)!.text();
      expect(last()).toContain('Sending…');

      vi.mocked(chatView.splitChatLinks).mockClear();
      delivery.resolve({ ok: false, error: 'session refused the message' });
      await flushPromises();
      expect(last()).toContain('Failed · retry');
      expect(last()).toContain('session refused the message');
      expect(new Set(renderedTexts())).toEqual(new Set(['mine']));
    });

    it('takes the focus on a chat switch, but not from another text field or an open dialog', async () => {
      const other = document.body.appendChild(document.createElement('input'));
      try {
        input().blur();
        appState.activeSessionId = 'two';
        await flushPromises();
        expect(document.activeElement).toBe(input());

        other.focus();
        appState.activeSessionId = 'one';
        await flushPromises();
        expect(document.activeElement).toBe(other);

        other.blur();
        contextMenu.visible = true;
        appState.activeSessionId = 'two';
        await flushPromises();
        expect(document.activeElement).toBe(document.body);
      } finally {
        contextMenu.visible = false;
        other.remove();
      }
    });
  });

  describe('keeping the reader\'s place', () => {
    const MESSAGE_PX = 100;
    let paneHeight: number;
    let resizeCallbacks: Set<() => void>;
    let replies: number;

    /** jsdom has no layout: give the thread a height per message and a real, clamped scroll position. */
    function layOutThread(): void {
      const prototype = HTMLElement.prototype;
      const messageCount = (el: HTMLElement) => el.querySelectorAll('.chat-pane__message').length;
      vi.spyOn(prototype, 'clientHeight', 'get').mockImplementation(() => paneHeight);
      vi.spyOn(prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
        return paneHeight === 0 ? 0 : Math.max(paneHeight, messageCount(this) * MESSAGE_PX);
      });
      Object.defineProperty(prototype, 'scrollTo', {
        configurable: true,
        value(this: HTMLElement, { top }: { top: number }) { userScroll(this, top); },
      });
    }

    function userScroll(el: HTMLElement, top: number): void {
      if (paneHeight === 0) return;
      el.scrollTop = Math.max(0, Math.min(top, el.scrollHeight - el.clientHeight));
      el.dispatchEvent(new Event('scroll'));
    }

    const threadEl = () => wrapper!.get('.chat-pane__thread').element as HTMLElement;
    const fromEnd = () => threadEl().scrollHeight - threadEl().clientHeight - threadEl().scrollTop;
    const resize = () => { for (const callback of resizeCallbacks) callback(); };

    async function reply(sessionId = 'one'): Promise<void> {
      replies += 1;
      const seq = 1000 + replies;
      for (const listener of chatEntryListeners) {
        listener({ seq, record: { sessionId, sessionName: sessionId, text: `reply ${seq}`, at: seq } });
      }
      await flushPromises();
    }

    beforeEach(async () => {
      paneHeight = 400;
      replies = 0;
      resizeCallbacks = new Set();
      vi.stubGlobal('ResizeObserver', class {
        constructor(private readonly callback: () => void) {}
        observe(): void { resizeCallbacks.add(this.callback); }
        disconnect(): void { resizeCallbacks.delete(this.callback); }
      });
      history.mockImplementation(async (sessionId: string) => Array.from({ length: 20 }, (_, index) => ({
        seq: index + 1,
        record: { sessionId, sessionName: sessionId, text: `${sessionId} ${index}`, at: index },
      })));
      layOutThread();
      wrapper = mount(ChatPane, { props: { paneActive: true }, global: { plugins: [createPinia()] } });
      await flushPromises();
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    it('stays put when another session gets a message or the session list updates', async () => {
      userScroll(threadEl(), 500);
      await reply('two');
      expect(threadEl().scrollTop).toBe(500);
      appState.sessions = appState.sessions.map(session => ({ ...session }));
      await flushPromises();
      expect(threadEl().scrollTop).toBe(500);
    });

    it('stays put when a message arrives while the user reads further up', async () => {
      userScroll(threadEl(), 500);
      await reply();
      resize();
      expect(threadEl().scrollTop).toBe(500);
    });

    it('follows a new message when the user is near the end', async () => {
      userScroll(threadEl(), threadEl().scrollHeight - paneHeight - 40);
      await reply();
      expect(fromEnd()).toBe(0);
    });

    it('shows the end of the other chat on a session switch', async () => {
      userScroll(threadEl(), 500);
      appState.activeSessionId = 'two';
      await flushPromises();
      expect(fromEnd()).toBe(0);
    });

    it('shows the user\'s own message, then keeps the place they scroll to while it is delivered', async () => {
      const delivery = deferred<{ ok: true }>();
      chatSend.mockReturnValueOnce(delivery.promise);
      userScroll(threadEl(), 500);
      await wrapper!.get('.chat-pane__input').setValue('mine');
      await wrapper!.get('.chat-pane__composer').trigger('submit');
      await flushPromises();
      expect(fromEnd()).toBe(0);

      userScroll(threadEl(), 500);
      const { originId } = chatSend.mock.calls[0][0];
      for (const listener of chatEntryListeners) {
        listener({ seq: 2000, record: { sessionId: 'one', sessionName: 'First', text: 'mine', at: 1, originId } });
      }
      delivery.resolve({ ok: true });
      await flushPromises();
      expect(threadEl().scrollTop).toBe(500);
    });

    it('stays at the end when the composer grows or the hidden pane is shown again', async () => {
      paneHeight = 250;
      resize();
      expect(fromEnd()).toBe(0);

      paneHeight = 0;
      resize();
      await reply();
      paneHeight = 400;
      resize();
      expect(fromEnd()).toBe(0);
    });

    it('opens at the end when the history was loaded before the pane', async () => {
      const pinia = createPinia();
      await useChatStore(pinia).loadSessions(['one']);
      wrapper!.unmount();
      wrapper = mount(ChatPane, { props: { paneActive: true }, global: { plugins: [pinia] } });
      await nextTick();
      expect(fromEnd()).toBe(0);
    });
  });
});
