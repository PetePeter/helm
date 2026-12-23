import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { ChatJournalEntry } from '../src/mobile/mobile-chat-journal.js';
import type { ChatRecordInput } from '../src/mobile/mobile-envelope.js';
import { DeliveryLock } from '../src/session/delivery-lock.js';
import { useChatStore } from '../renderer/stores/chat.js';

const listeners = new Set<(entry: ChatJournalEntry) => void>();
let historyFor: (sessionId: string) => Promise<ChatJournalEntry[]>;
let send: (input: { sessionId: string; text: string; filePath?: string; originId?: string }) => Promise<{ ok: true } | { ok: false; error: string }>;

function entry(
  seq: number,
  sessionId: string,
  text: string,
  originId?: string,
  kind?: ChatRecordInput['kind'],
  at = seq * 1000,
): ChatJournalEntry {
  return {
    seq,
    record: {
      sessionId,
      sessionName: sessionId,
      text,
      at,
      ...(originId ? { originId } : {}),
      ...(kind ? { kind } : {}),
    },
  };
}

function emit(value: ChatJournalEntry): void {
  for (const listener of listeners) listener(value);
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  setActivePinia(createPinia());
  listeners.clear();
  historyFor = async () => [];
  send = async () => ({ ok: true });
  vi.stubGlobal('window', {
    helm: {
      chat: {
        chatHistory: (sessionId: string) => historyFor(sessionId),
        chatSend: (input: Parameters<typeof send>[0]) => send(input),
        onChatEntry: (listener: (value: ChatJournalEntry) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    },
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('Chat store', () => {
  it('subscribes before loading history and deduplicates the overlap by seq', async () => {
    let finishHistory!: (entries: ChatJournalEntry[]) => void;
    historyFor = sessionId => sessionId === 'two'
      ? new Promise(resolve => { finishHistory = resolve; })
      : Promise.resolve([]);
    const store = useChatStore();

    const loading = store.start(['one']);
    const loadingTwo = store.loadSessions(['two']);
    const live = entry(2, 'two', 'Reply during load');
    emit(live);
    finishHistory([entry(1, 'two', 'Older reply'), live]);
    await Promise.all([loading, loadingTwo]);

    expect(store.messagesFor('two').map(message => message.record.text)).toEqual(['Older reply', 'Reply during load']);
    expect(store.unreadCountFor('two')).toBe(1);

    store.stop();
    emit(entry(3, 'two', 'After stop'));
    expect(store.messagesFor('two').map(message => message.record.text)).toEqual(['Older reply', 'Reply during load']);
  });

  it('counts incoming unread messages per session and clears them when that thread is viewed', async () => {
    historyFor = async sessionId => [entry(sessionId === 'one' ? 1 : 2, sessionId, 'history')];
    const store = useChatStore();
    await store.start(['one', 'two']);

    expect(store.unreadCountFor('one')).toBe(0);
    expect(store.unreadCountFor('two')).toBe(0);

    emit(entry(3, 'one', 'reply for one'));
    emit(entry(4, 'two', 'reply for two'));
    emit(entry(5, 'one', 'desktop turn', 'desktop:turn-1'));
    emit(entry(6, 'one', 'artifact notice', undefined, 'artifact'));

    expect(store.unreadCountFor('one')).toBe(1);
    expect(store.unreadCountFor('two')).toBe(1);

    store.setViewedSession('one');
    expect(store.unreadCountFor('one')).toBe(0);
    expect(store.unreadCountFor('two')).toBe(1);

    emit(entry(7, 'one', 'reply while viewed'));
    expect(store.unreadCountFor('one')).toBe(0);

    store.setViewedSession(null);
    emit(entry(8, 'one', 'reply while away'));
    expect(store.unreadCountFor('one')).toBe(1);
    expect(store.unreadCountFor('two')).toBe(1);
    store.stop();
  });

  it('catches up unread messages from journal history after the listener stops', async () => {
    historyFor = async () => [entry(1, 'one', 'seen')];
    const store = useChatStore();
    await store.start(['one']);
    store.stop();

    historyFor = async () => [entry(1, 'one', 'seen'), entry(2, 'one', 'arrived while stopped')];
    await store.start(['one']);

    expect(store.unreadCountFor('one')).toBe(1);
    store.stop();
  });

  it('keeps one live subscription until all pane consumers stop', async () => {
    const store = useChatStore();
    await Promise.all([store.start(['one']), store.start(['one'])]);
    expect(listeners.size).toBe(1);

    store.stop();
    emit(entry(1, 'one', 'still subscribed'));
    expect(store.unreadCountFor('one')).toBe(1);

    store.stop();
    emit(entry(2, 'one', 'after final stop'));
    expect(store.unreadCountFor('one')).toBe(1);
    store.stop();
  });

  it('keeps drafts and attachment selections per session', () => {
    const store = useChatStore();
    store.setDraft('one', 'first draft');
    store.setAttachment('one', 'C:/first.txt');
    store.setDraft('two', 'second draft');
    store.setAttachment('two', 'C:/second.txt');

    expect(store.draftFor('one')).toBe('first draft');
    expect(store.attachmentFor('one')).toBe('C:/first.txt');
    expect(store.draftFor('two')).toBe('second draft');
    expect(store.attachmentFor('two')).toBe('C:/second.txt');
  });

  it('sends an uploaded attachment path and metadata, then clears the selection', async () => {
    const store = useChatStore();
    store.setDraft('one', 'inspect this file');
    store.setAttachment('one', 'C:/app-data/chat-files/report.pdf', {
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 15,
      artifactId: 'chat-files',
      attachmentId: 'report',
    });

    await store.send('one');

    expect(store.messagesFor('one')[0].record).toMatchObject({
      text: 'inspect this file',
      filePath: 'C:/app-data/chat-files/report.pdf',
      filename: 'report.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 15,
      artifactId: 'chat-files',
      attachmentId: 'report',
    });
    expect(store.attachmentFor('one')).toBeNull();
  });

  it('fixes send order before async checks and keeps each attachment and retry with its own turn', async () => {
    const deliveryLock = new DeliveryLock();
    const finishFirstCheck = deferred<void>();
    const finishFirstDelivery = deferred<void>();
    const finishSecondDelivery = deferred<void>();
    const started: Array<{ text: string; filePath?: string }> = [];
    let firstAttempt = true;
    send = async input => {
      if (input.text === 'first message' && firstAttempt) await finishFirstCheck.promise;
      return deliveryLock.run(input.sessionId, async () => {
        started.push({ text: input.text, ...(input.filePath ? { filePath: input.filePath } : {}) });
        if (input.text === 'first message' && firstAttempt) {
          firstAttempt = false;
          await finishFirstDelivery.promise;
          return { ok: false, error: 'first delivery failed' };
        }
        if (input.text === 'second message') await finishSecondDelivery.promise;
        return { ok: true };
      });
    };

    const store = useChatStore();
    store.setDraft('one', 'first message');
    store.setAttachment('one', 'C:/first.txt', { filename: 'first.txt', mimeType: 'text/plain' });
    const firstSend = store.send('one');

    store.setDraft('one', 'second message');
    store.setAttachment('one', 'C:/second.txt', { filename: 'second.txt', mimeType: 'text/markdown' });
    const secondSend = store.send('one');

    await Promise.resolve();
    expect(started).toEqual([]);
    expect(store.messagesFor('one').map(message => ({
      text: message.record.text,
      filePath: message.record.filePath,
      filename: message.record.filename,
      status: message.status,
    }))).toEqual([
      { text: 'first message', filePath: 'C:/first.txt', filename: 'first.txt', status: 'sending' },
      { text: 'second message', filePath: 'C:/second.txt', filename: 'second.txt', status: 'sending' },
    ]);

    finishFirstCheck.resolve();
    await vi.waitFor(() => expect(started).toEqual([{ text: 'first message', filePath: 'C:/first.txt' }]));
    finishFirstDelivery.resolve();
    await expect(firstSend).resolves.toBe(false);
    await vi.waitFor(() => expect(started).toEqual([
      { text: 'first message', filePath: 'C:/first.txt' },
      { text: 'second message', filePath: 'C:/second.txt' },
    ]));

    expect(store.messagesFor('one').map(message => message.status)).toEqual(['failed', 'sending']);
    const first = store.messagesFor('one').find(message => message.record.text === 'first message');
    const retryFirst = store.retry('one', first!.record.originId!);
    expect(store.messagesFor('one').map(message => message.status)).toEqual(['sending', 'sending']);
    expect(started).toHaveLength(2);

    finishSecondDelivery.resolve();
    await expect(secondSend).resolves.toBe(true);
    expect(first?.record).toMatchObject({ filePath: 'C:/first.txt', filename: 'first.txt', mimeType: 'text/plain' });
    await expect(retryFirst).resolves.toBe(true);
    expect(started).toEqual([
      { text: 'first message', filePath: 'C:/first.txt' },
      { text: 'second message', filePath: 'C:/second.txt' },
      { text: 'first message', filePath: 'C:/first.txt' },
    ]);
    expect(store.messagesFor('one').map(message => message.status)).toEqual(['sent', 'sent']);
  });

  it('sends supplied text through Chat without replacing the Chat composer draft', async () => {
    const store = useChatStore();
    store.setDraft('one', 'keep this composer draft');

    await store.sendText('one', 'send this from the session draft');

    expect(store.messagesFor('one')[0].record.text).toBe('send this from the session draft');
    expect(store.draftFor('one')).toBe('keep this composer draft');
  });

  it('keeps a failed desktop send visible as Failed without adding a journal turn', async () => {
    send = async () => ({ ok: false, error: 'session is not accepting input' });
    const store = useChatStore();
    store.setDraft('one', 'please continue');

    await store.send('one');

    const messages = store.messagesFor('one');
    expect(messages).toHaveLength(1);
    expect(messages[0].status).toBe('failed');
    expect(messages[0].record.originId).toMatch(/^desktop:/);
    expect(store.journalEntriesFor('one')).toHaveLength(0);
  });

  it('reconciles the optimistic turn with its journal echo and keeps Sent status', async () => {
    const store = useChatStore();
    await store.start(['one']);
    send = async input => {
      emit(entry(1, input.sessionId, input.text, input.originId));
      return { ok: true };
    };
    store.setDraft('one', 'hello from desktop');

    await store.send('one');

    const messages = store.messagesFor('one');
    expect(messages).toHaveLength(1);
    expect(messages[0].status).toBe('sent');
    expect(messages[0].seq).toBe(1);
    expect(store.journalEntriesFor('one')).toHaveLength(1);
  });

  it('keeps an earlier echoed send before a later pending send when the echo has a later timestamp', async () => {
    const finishFirst = deferred<{ ok: true }>();
    const finishSecond = deferred<{ ok: true } | { ok: false; error: string }>();
    const started: string[] = [];
    send = async input => {
      started.push(input.text);
      return input.text === 'first' ? finishFirst.promise : finishSecond.promise;
    };
    const store = useChatStore();
    await store.start(['one']);

    store.setDraft('one', 'first');
    const firstSend = store.send('one');
    const firstOriginId = store.messagesFor('one')[0].record.originId!;
    store.setDraft('one', 'second');
    const secondSend = store.send('one');
    const secondAt = store.messagesFor('one').find(message => message.record.text === 'second')!.record.at;

    finishFirst.resolve({ ok: true });
    await expect(firstSend).resolves.toBe(true);
    await vi.waitFor(() => expect(started).toEqual(['first', 'second']));

    emit(entry(1, 'one', 'first', firstOriginId, undefined, secondAt + 10_000));
    expect(store.messagesFor('one').map(message => message.record.text)).toEqual(['first', 'second']);
    finishSecond.resolve({ ok: false, error: 'session closed while queued' });
    await expect(secondSend).resolves.toBe(false);
    expect(store.messagesFor('one').map(message => ({ text: message.record.text, status: message.status }))).toEqual([
      { text: 'first', status: 'sent' },
      { text: 'second', status: 'failed' },
    ]);
    store.stop();
  });

  it('keeps retry echoes in journal order in the current and a fresh store', async () => {
    let aAttempts = 0;
    const journal: ChatJournalEntry[] = [];
    let nextSeq = 1;
    let firstAt = 0;
    send = async input => {
      if (input.text === 'A' && aAttempts++ === 0) return { ok: false, error: 'first attempt failed' };
      const at = firstAt + nextSeq * 1000;
      const echo = entry(nextSeq++, 'one', input.text, input.originId, undefined, at);
      journal.push(echo);
      emit(echo);
      return { ok: true };
    };
    const store = useChatStore();
    await store.start(['one']);

    firstAt = Date.now();
    store.setDraft('one', 'A');
    await expect(store.send('one')).resolves.toBe(false);
    const originA = store.messagesFor('one').find(message => message.record.text === 'A')!.record.originId!;

    store.setDraft('one', 'B');
    await expect(store.send('one')).resolves.toBe(true);
    const reply = entry(nextSeq, 'one', 'reply', undefined, undefined, firstAt + nextSeq * 1000);
    nextSeq += 1;
    journal.push(reply);
    emit(reply);

    await expect(store.retry('one', originA)).resolves.toBe(true);
    expect(store.messagesFor('one').map(message => message.record.text)).toEqual(['B', 'reply', 'A']);
    store.stop();

    historyFor = async () => journal;
    setActivePinia(createPinia());
    const freshStore = useChatStore();
    await freshStore.start(['one']);
    expect(freshStore.messagesFor('one').map(message => message.record.text)).toEqual(['B', 'reply', 'A']);
    freshStore.stop();
  });

  it.each([
    { state: 'closed', error: 'Session not found: one' },
    { state: 'frozen', error: 'Session is frozen' },
  ])('marks a queued turn failed when the session becomes $state', async ({ state, error }) => {
    const finishFirst = deferred<{ ok: true }>();
    let sessionState: 'open' | 'closed' | 'frozen' = 'open';
    send = async input => {
      if (input.text === 'first') return finishFirst.promise;
      if (sessionState === 'closed') return { ok: false, error: 'Session not found: one' };
      if (sessionState === 'frozen') return { ok: false, error: 'Session is frozen' };
      return { ok: true };
    };
    const store = useChatStore();
    store.setDraft('one', 'first');
    const firstSend = store.send('one');
    store.setDraft('one', 'queued');
    const queuedSend = store.send('one');

    sessionState = state;
    finishFirst.resolve({ ok: true });
    await expect(firstSend).resolves.toBe(true);
    await expect(queuedSend).resolves.toBe(false);
    expect(store.messagesFor('one').map(message => ({ text: message.record.text, status: message.status, error: message.error }))).toEqual([
      { text: 'first', status: 'sent', error: undefined },
      { text: 'queued', status: 'failed', error },
    ]);
  });
});
