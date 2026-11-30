import { describe, expect, it } from 'vitest';
import { moveInitialPromptsToSessionStart } from '../src/config/initial-prompt-migration.js';

const prompt = (sequence: string) => [{ label: 'p', sequence }];

describe('moveInitialPromptsToSessionStart', () => {
  it('zeroes hooked CLI types and keeps the most common text, minus sequence keys', () => {
    const entries = {
      a: { hooks: { provider: 'claude' }, initialPrompt: prompt('Plan first.\n{NoSend}') },
      b: { hooks: { provider: 'claude' }, initialPrompt: prompt('Plan first.\n{NoSend}') },
      c: { hooks: { provider: 'codex' }, initialPrompt: prompt('Other.{Enter}') },
      shell: { initialPrompt: prompt('dir{Enter}') },
    };
    const result = moveInitialPromptsToSessionStart(entries);
    expect(result).toEqual({ instructions: 'Plan first.', changedIds: ['a', 'b', 'c'] });
    expect(entries.a.initialPrompt).toEqual([]);
    expect(entries.c.initialPrompt).toEqual([]);
    expect(entries.shell.initialPrompt).toEqual(prompt('dir{Enter}'));
  });

  it("drops Helm's old shipped prompt without overriding the injection default", () => {
    const entries = { a: { hooks: {}, initialPrompt: prompt('Call session_info to get Helm MCP initial information.{Enter}') } };
    expect(moveInitialPromptsToSessionStart(entries)).toEqual({ instructions: null, changedIds: ['a'] });
  });
});
