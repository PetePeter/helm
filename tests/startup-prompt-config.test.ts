import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as YAML from 'yaml';
import { ConfigLoader } from '../src/config/loader.js';
import { CLAUDE_FOLDER_TRUST_PROMPT, LEGACY_TRUST_FOLDER_PROMPT } from '../src/config/startup-prompt-rules.js';

const profileDir = mkdtempSync(path.join(tmpdir(), 'helm-startup-prompts-'));
const ids = {
  codex: '91000000-0000-4000-8000-000000000001',
  codexOff: '91000000-0000-4000-8000-000000000002',
  claudePath: '91000000-0000-4000-8000-000000000003',
  unknown: '91000000-0000-4000-8000-000000000004',
  copilot: '91000000-0000-4000-8000-000000000005',
  claudeSeeded: '91000000-0000-4000-8000-000000000006',
  claudeOwn: '91000000-0000-4000-8000-000000000007',
};

writeFileSync(path.join(profileDir, 'settings.yaml'), YAML.stringify({
  hapticFeedback: true,
  notifications: true,
  escProtectionEnabled: true,
}), 'utf8');
writeFileSync(path.join(profileDir, 'cli-types.yaml'), YAML.stringify({
  [ids.codex]: { id: ids.codex, name: 'Luna XHigh', displayName: 'Luna XHigh', spawnCommand: 'codex --model xhigh' },
  [ids.codexOff]: { id: ids.codexOff, name: 'Codex Off', displayName: 'Codex Off', spawnCommand: 'codex', startupPrompts: [] },
  [ids.claudePath]: { id: ids.claudePath, name: 'Claude Path', displayName: 'Claude Path', spawnCommand: '"C:\\Tools\\claude.exe" --session-id x' },
  [ids.unknown]: { id: ids.unknown, name: 'Custom', displayName: 'Custom', spawnCommand: 'my-agent' },
  // Seeded before Claude Code changed its trust wording: only the legacy rule.
  [ids.claudeSeeded]: { id: ids.claudeSeeded, name: 'Claude Seeded', displayName: 'Claude Seeded', spawnCommand: 'claude', provider: 'claude', startupPrompts: [LEGACY_TRUST_FOLDER_PROMPT] },
  [ids.claudeOwn]: { id: ids.claudeOwn, name: 'Claude Own', displayName: 'Claude Own', spawnCommand: 'claude', provider: 'claude', startupPrompts: [{ regex: 'my own rule' }] },
  [ids.copilot]: { id: ids.copilot, name: 'Copilot Custom', displayName: 'Copilot Custom', spawnCommand: 'copilot --agent' },
}), 'utf8');

const loader = new ConfigLoader(profileDir);
loader.load();

describe('ConfigLoader.getStartupPrompts', () => {
  it('uses the launch command when custom CLI types omit startupPrompts', () => {
    const rules = loader.getStartupPrompts(ids.codex);
    expect(rules).toHaveLength(2);
    expect(rules.map(rule => rule.regex)).toEqual(expect.arrayContaining([
      expect.stringContaining('contents'),
      expect.stringContaining('allow'),
    ]));
    expect(loader.getStartupPrompts(ids.claudePath)[0].regex).toContain('files');
    expect(loader.getStartupPrompts(ids.copilot)[0].regex).toContain('confirm');
    expect(loader.getStartupPrompts(ids.unknown)).toEqual([]);
  });

  it("adds Claude's current folder-trust rule beside a seeded legacy one, and leaves a rewritten list alone", () => {
    expect(loader.getStartupPrompts(ids.claudeSeeded).map(rule => rule.regex)).toEqual([LEGACY_TRUST_FOLDER_PROMPT.regex, CLAUDE_FOLDER_TRUST_PROMPT.regex]);
    expect(loader.getStartupPrompts(ids.claudeOwn)).toEqual([{ regex: 'my own rule' }]);
  });

  it('respects an explicit empty list as disabled', () => {
    expect(loader.getStartupPrompts(ids.codexOff)).toEqual([]);
  });
});

afterAll(() => rmSync(profileDir, { recursive: true, force: true }));

describe('ConfigLoader.getBuiltInPatterns', () => {
  // Copilot CLI's bundled xterm-headless can throw this mid-input and leave
  // the CLI alive but unusable; the built-in rule restarts it with resume.
  it('gives copilot a restart rule for its xterm isWrapped crash', () => {
    const [rule] = loader.getBuiltInPatterns(ids.copilot);
    expect(rule.action).toBe('restart');
    expect(new RegExp(rule.regex, 'i').test("TypeError: Cannot set properties of undefined (setting 'isWrapped')\n    at A.lineFeed")).toBe(true);
    expect(new RegExp(rule.regex, 'i').test('Cannot set properties of undefined')).toBe(false);
  });

  it('has no built-in rules for other CLI families', () => {
    expect(loader.getBuiltInPatterns(ids.codex)).toEqual([]);
    expect(loader.getBuiltInPatterns(ids.unknown)).toEqual([]);
  });
});
