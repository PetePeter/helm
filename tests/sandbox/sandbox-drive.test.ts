/**
 * The driver's pure parts: key parsing for `press`, MCP result unwrapping for `mcp`. The CDP/UI
 * half is exercised end-to-end against a real sandbox window (docs/sandbox-mode.md), not mocked.
 */
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script, no types
import { DEFAULT_DEBUG_PORT, findFreePort, parseKey, parseToolResult, pickWindow } from '../../scripts/sandbox-drive.mjs';

describe('press <key>', () => {
  it('punctuation types itself and is never mistaken for a navigation key (\'%\' charCode is 37 = ArrowLeft)', () => {
    for (const char of ['%', '=', '_', '.', '"', '\\', '&']) {
      expect(parseKey(char), char).toMatchObject({ key: char, text: char, windowsVirtualKeyCode: 0 });
    }
    expect(parseKey(' ')).toMatchObject({ text: ' ', windowsVirtualKeyCode: 32 });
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
