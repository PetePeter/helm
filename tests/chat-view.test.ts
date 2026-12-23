import { describe, expect, it } from 'vitest';
import { chatOriginLabel, chatScrollTarget, splitChatLinks } from '../renderer/chat-view.js';

describe('chat message presentation', () => {
  it('labels user turns by their origin namespace', () => {
    expect(chatOriginLabel({ originId: 'desktop:abc' })).toBe('Desktop');
    expect(chatOriginLabel({ originId: 'phone-1:abc' })).toBe('Phone');
    expect(chatOriginLabel({})).toBeNull();
  });

  it('labels a broadcast as such, never as a phone message', () => {
    expect(chatOriginLabel({ originId: 'broadcast:request-0001', broadcast: true })).toBe('Broadcast');
  });

  it('splits safe web links from plain text and keeps trailing punctuation out of the link', () => {
    expect(splitChatLinks('See https://example.com/path.')).toEqual([
      { text: 'See ' },
      { text: 'https://example.com/path', href: 'https://example.com/path' },
      { text: '.' },
    ]);
    expect(splitChatLinks('javascript:alert(1)')).toEqual([{ text: 'javascript:alert(1)' }]);
  });
});

describe('chatScrollTarget', () => {
  const geo = { scrollTop: 500, scrollHeight: 2000, clientHeight: 400 };
  const key = (k: string, ctrlKey = false) => ({ key: k, ctrlKey, shiftKey: false, altKey: false, metaKey: false });

  it('pages within the thread bounds, even from the composer', () => {
    expect(chatScrollTarget(key('PageUp'), true, geo)).toBe(140);
    expect(chatScrollTarget(key('PageDown'), true, geo)).toBe(860);
    expect(chatScrollTarget(key('PageUp'), true, { ...geo, scrollTop: 100 })).toBe(0);
    expect(chatScrollTarget(key('PageDown'), true, { ...geo, scrollTop: 1500 })).toBe(1600);
  });

  it('leaves plain Home/End to the composer caret but honours them elsewhere', () => {
    expect(chatScrollTarget(key('Home'), true, geo)).toBeNull();
    expect(chatScrollTarget(key('End'), true, geo)).toBeNull();
    expect(chatScrollTarget(key('Home'), false, geo)).toBe(0);
    expect(chatScrollTarget(key('End'), false, geo)).toBe(1600);
  });

  it('jumps with Ctrl+Home/End while typing', () => {
    expect(chatScrollTarget(key('Home', true), true, geo)).toBe(0);
    expect(chatScrollTarget(key('End', true), true, geo)).toBe(1600);
  });

  it('ignores shifted chords so text selection keeps working', () => {
    expect(chatScrollTarget({ ...key('End', true), shiftKey: true }, true, geo)).toBeNull();
    expect(chatScrollTarget(key('a'), false, geo)).toBeNull();
  });
});
