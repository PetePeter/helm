import { describe, it, expect } from 'vitest';
import { buildCmdScript, isAllowedSetupCommand } from '../src/utils/external-shell-script.js';

describe('buildCmdScript', () => {
  it('keeps quotes exactly as written', () => {
    const line = `claude mcp add helm http://x --header "Authorization: Bearer \${HELM_MCP_TOKEN}"`;
    expect(buildCmdScript(line)).toBe(`${line}\r\n`);
  });
});

describe('isAllowedSetupCommand', () => {
  it('refuses anything else', () => {
    expect(isAllowedSetupCommand('del /s /q C:\\')).toBe(false);
    expect(isAllowedSetupCommand('claude mcp add helm x & del C:\\x')).toBe(false);
    expect(isAllowedSetupCommand('')).toBe(false);
  });
});
