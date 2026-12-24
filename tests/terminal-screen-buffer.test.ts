import { describe, expect, it } from 'vitest';
import { TerminalScreenBuffer } from '../src/session/terminal-screen-buffer.js';

describe('TerminalScreenBuffer.tail', () => {
  it('gives the cursor as an index in the rows it returns, also past scrollback', async () => {
    const screens = new TerminalScreenBuffer();
    screens.attach('s', { cols: 40, rows: 6 });
    screens.append('s', '$ ls\r\na.txt\r\n\r\n');
    expect(await screens.tail('s', 50)).toEqual({ screen: ['$ ls', 'a.txt', '', '', '', ''], cursorRow: 3 });

    screens.append('s', Array.from({ length: 10 }, (_, i) => `row ${i}`).join('\r\n'));
    const { screen, cursorRow } = await screens.tail('s', 8);
    expect(screen).toHaveLength(8);
    expect(screen[cursorRow!]).toBe('row 9');

    // Two rows up from the end, but only one row asked for: the cursor is not in it.
    screens.append('s', '\x1b[2A');
    expect(await screens.tail('s', 1)).toEqual({ screen: ['row 9'] });
    screens.clearAll();
  });

  it('gives no cursor while it is hidden: Claude parks it under a short screen', async () => {
    const screens = new TerminalScreenBuffer();
    screens.attach('s', { cols: 40, rows: 6 });
    screens.append('s', '\x1b[?2');
    screens.append('s', '5l\x1b[H\u276f hi\x1b[6;1H');
    expect(await screens.tail('s', 50)).toEqual({ screen: ['\u276f hi', '', '', '', '', ''] });

    screens.append('s', '\x1b[?25h');
    expect((await screens.tail('s', 50)).cursorRow).toBe(5);

    // A new terminal of the same session starts with its cursor visible.
    screens.append('s', '\x1b[?25l');
    screens.attach('s', { cols: 40, rows: 6 });
    expect((await screens.tail('s', 50)).cursorRow).toBe(0);
    screens.clearAll();
  });
});
