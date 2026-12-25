import type { ChatRecordInput } from '../src/mobile/mobile-envelope.js';

export interface ChatTextSegment {
  text: string;
  href?: string;
}

const WEB_LINK = /https?:\/\/[^\s<>"']+/gi;
const TRAILING_PUNCTUATION = /[.,!?;:)\]}]+$/;

/** A user turn's origin comes from the journal ID namespace; a broadcast has its own marker. */
export function chatOriginLabel(record: Pick<ChatRecordInput, 'originId' | 'broadcast'>): 'Broadcast' | 'Phone' | 'Desktop' | null {
  if (record.broadcast) return 'Broadcast';
  const originId = record.originId?.toLowerCase();
  if (!originId) return null;
  if (originId.startsWith('desktop:')) return 'Desktop';
  return 'Phone';
}

/** Split plain text into safe web links and text; non-http schemes remain inert. */
export function splitChatLinks(text: string): ChatTextSegment[] {
  const segments: ChatTextSegment[] = [];
  let previousEnd = 0;

  for (const match of text.matchAll(WEB_LINK)) {
    const start = match.index ?? 0;
    const candidate = match[0];
    const trimmed = candidate.replace(TRAILING_PUNCTUATION, '');
    if (!trimmed) continue;
    if (start > previousEnd) segments.push({ text: text.slice(previousEnd, start) });
    segments.push({ text: trimmed, href: trimmed });
    const tail = candidate.slice(trimmed.length);
    if (tail) segments.push({ text: tail });
    previousEnd = start + candidate.length;
  }

  if (previousEnd < text.length) segments.push({ text: text.slice(previousEnd) });
  return segments.length ? segments : [{ text }];
}

export function formatChatFileSize(sizeBytes: number | undefined): string | undefined {
  if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes < 0) return undefined;
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / 1024 / 1024).toFixed(1)} MB`;
}

export interface ChatScrollGeometry {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** Closer to the end than this counts as reading along. */
const NEAR_END_PX = 60;

/** Whether the reader is at (or nearly at) the newest message, so the thread should follow new ones. */
export function isNearThreadEnd(thread: ChatScrollGeometry): boolean {
  return thread.scrollHeight - thread.scrollTop - thread.clientHeight < NEAR_END_PX;
}

/** A page step keeps one line of overlap so the reader does not lose their place. */
const CHAT_PAGE_OVERLAP = 0.9;

/**
 * Where a navigation key scrolls the chat thread, or null when the key is not
 * one. PageUp/PageDown and Ctrl+Home/End work while typing; plain Home/End are
 * left to the composer's caret when it holds focus.
 */
export function chatScrollTarget(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey'>,
  inComposer: boolean,
  thread: ChatScrollGeometry,
): number | null {
  if (event.altKey || event.metaKey || event.shiftKey) return null;
  const bottom = Math.max(0, thread.scrollHeight - thread.clientHeight);
  const page = thread.clientHeight * CHAT_PAGE_OVERLAP;
  switch (event.key) {
    case 'PageUp': return event.ctrlKey ? null : Math.max(0, thread.scrollTop - page);
    case 'PageDown': return event.ctrlKey ? null : Math.min(bottom, thread.scrollTop + page);
    case 'Home': return event.ctrlKey || !inComposer ? 0 : null;
    case 'End': return event.ctrlKey || !inComposer ? bottom : null;
    default: return null;
  }
}
