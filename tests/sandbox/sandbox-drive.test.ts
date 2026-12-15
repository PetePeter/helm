/**
 * The driver's pure parts: key parsing for `press`, MCP result unwrapping for `mcp`. The CDP/UI
 * half is exercised end-to-end against a real sandbox window (docs/sandbox-mode.md), not mocked.
 */
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script, no types
import { DEFAULT_DEBUG_PORT, findFreePort, parseKey, parseToolResult, pickWindow } from '../../scripts/sandbox-drive.mjs';

describe('press <key>', () => {
  it('maps named keys to CDP key events', () => {
    expect(parseKey('Enter')).toMatchObject({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', modifiers: 0 });
    expect(parseKey('Escape')).toMatchObject({ code: 'Escape', windowsVirtualKeyCode: 27 });
    expect(parseKey('ArrowDown')).toMatchObject({ windowsVirtualKeyCode: 40 });
    expect(parseKey('F5')).toMatchObject({ windowsVirtualKeyCode: 116 });
  });

  it('builds the modifier bitmask for chords, and a chord produces no text', () => {
    const chord = parseKey('Control+Shift+K');
    expect(chord).toMatchObject({ key: 'K', code: 'KeyK', windowsVirtualKeyCode: 75, modifiers: 2 | 8 });
    expect(chord.text).toBeUndefined();
    expect(parseKey('Alt+ArrowLeft').modifiers).toBe(1);
  });

  it('a plain character types itself', () => {
    expect(parseKey('a')).toMatchObject({ key: 'a', code: 'KeyA', text: 'a' });
    expect(parseKey('7')).toMatchObject({ code: 'Digit7', text: '7' });
  });

  it('punctuation types itself and is never mistaken for a navigation key (\'%\' charCode is 37 = ArrowLeft)', () => {
    for (const char of ['%', '=', '_', '.', '"', '\\', '&']) {
      expect(parseKey(char), char).toMatchObject({ key: char, text: char, windowsVirtualKeyCode: 0 });
    }
    expect(parseKey(' ')).toMatchObject({ text: ' ', windowsVirtualKeyCode: 32 });
  });

  it('rejects what it cannot send instead of silently pressing something else', () => {
    expect(() => parseKey('Hyper+K')).toThrow(/unknown modifier/);
    expect(() => parseKey('Nonsense')).toThrow(/unknown key/);
  });
});

describe('mcp result unwrapping', () => {
  const wrap = (text: string) => ({ content: [{ type: 'text', text }] });

  it('parses a JSON text payload', () => {
    expect(parseToolResult(wrap('{"id":"abc","n":2}'))).toEqual({ id: 'abc', n: 2 });
  });

  it('drops a trailing plain-text reminder after a blank line (session_read_terminal appends one)', () => {
    expect(parseToolResult(wrap('{"stripped":["a"]}\n\nReminder: inspect the tail'))).toEqual({ stripped: ['a'] });
  });

  it('returns plain text as-is and a non-text result untouched', () => {
    expect(parseToolResult(wrap('just words'))).toBe('just words');
    expect(parseToolResult({ structured: true })).toEqual({ structured: true });
  });
});

describe('debug port', () => {
  it('defaults to the documented fixed port', () => {
    expect(DEFAULT_DEBUG_PORT).toBe(9333);
  });
});

describe('which window the driver attaches to', () => {
  const win = (index: number, title: string) => ({ index, title, url: 'file:///x', ws: `ws://127.0.0.1:9333/${index}` });

  it('only ever a window titled [SANDBOX …] — never "the first page", which could be another app on that port', () => {
    const windows = [win(0, 'Some other Chromium app'), win(1, '[SANDBOX ux] Helm — steer your fleet of agents')];
    expect(pickWindow(windows, undefined)?.index).toBe(1);
    expect(pickWindow([win(0, 'Helm — steer your fleet of agents')], undefined)).toBeNull();
    expect(pickWindow([], undefined)).toBeNull();
  });

  it('an explicit --window must also be a sandbox window', () => {
    const windows = [win(0, 'Some other app'), win(1, '[SANDBOX ux] Planner')];
    expect(pickWindow(windows, '1')?.index).toBe(1);
    expect(pickWindow(windows, '0')).toBeNull();
    expect(pickWindow(windows, '5')).toBeNull();
  });
});

describe('findFreePort', () => {
  it('fails when no port in the range is free, instead of handing back one that is busy', async () => {
    await expect(findFreePort(9333, 4, async () => false)).rejects.toThrow(/No free port in 9333-9336/);
  });

  it('walks past busy ports', async () => {
    expect(await findFreePort(9333, 4, async port => port >= 9335)).toBe(9335);
  });

  it('really skips a port something is listening on', async () => {
    const squatter = createServer();
    await new Promise<void>(resolve => squatter.listen(0, '127.0.0.1', resolve));
    const busy = (squatter.address() as { port: number }).port;
    try {
      const found = await findFreePort(busy, 5);
      expect(found).not.toBe(busy);
      expect(found).toBeGreaterThan(busy);
    } finally {
      await new Promise(resolve => squatter.close(resolve));
    }
  });
});
