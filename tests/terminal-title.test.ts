import { describe, it, expect } from 'vitest';
import { lastTerminalTitle } from '../src/utils/terminal-title.js';

describe('lastTerminalTitle', () => {
  it('reads a BEL-terminated OSC 0 title amid ConPTY setup sequences', () => {
    const chunk = '\x1b[?9001h\x1b[?1004h\x1b[?25l\x1b[2J\x1b[m\x1b[H\x1b]0;C:\\WINDOWS\\SYSTEM32\\cmd.exe - cmd.exe\x07\x1b[?25h';
    expect(lastTerminalTitle(chunk)).toBe('C:\\WINDOWS\\SYSTEM32\\cmd.exe - cmd.exe');
  });

  it('takes the last of several titles and accepts ST-terminated OSC 2', () => {
    expect(lastTerminalTitle('\x1b]0;first\x07text\x1b]2;second\x1b\\')).toBe('second');
  });

  it('is undefined for output that sets no title, including other OSCs', () => {
    expect(lastTerminalTitle('plain\r\n\x1b]8;;https://x\x07link\x1b]8;;\x07')).toBeUndefined();
  });
});
