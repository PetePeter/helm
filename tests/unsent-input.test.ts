import { describe, expect, it } from 'vitest';
import { UnsentInput } from '../src/session/unsent-input.js';

describe('UnsentInput', () => {
  const after = (...data: string[]) => {
    const input = new UnsentInput();
    for (const chunk of data) input.typed('s', chunk);
    return input.has('s');
  };

  it.each([
    ['typed text', ['h', 'i'], true],
    ['text after an Enter', ['done\rnext'], true],
    ['a pasted text with line breaks', ['\x1b[200~one\r\ntwo\r\x1b[201~'], true],
    ['text that was sent', ['h', 'i', '\r'], false],
    ['a paste that was sent', ['\x1b[200~one\rtwo\x1b[201~', '\r'], false],
    ['text dropped with Ctrl+C', ['hi', '\x03'], false],
    ['cursor keys', ['\x1b[A', '\x1b[1;5C', '\x1bOP', '\x1b[3~'], false],
    ['focus and mouse reports', ['\x1b[I', '\x1b[O', '\x1b[<35;20;10M'], false],
    ['a colour, version or device answer of the terminal', ['\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\', '\x1bP>|xterm.js(5.5.0)\x1b\\', '\x1b[>0;276;0c'], false],
    ['a typed letter and then such an answer', ['h', '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\'], true],
    ['a lone Esc', ['\x1b'], false],
  ])('%s', (_name, data, expected) => {
    expect(after(...data)).toBe(expected);
  });
});
