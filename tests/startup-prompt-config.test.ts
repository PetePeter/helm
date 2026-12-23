import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as YAML from 'yaml';
import { ConfigLoader } from '../src/config/loader.js';
import { CLAUDE_FOLDER_TRUST, CODEX_FOLDER_TRUST, COPILOT_FOLDER_TRUST, LEGACY_TRUST_FOLDER_PROMPT } from '../src/config/startup-prompt-rules.js';

const profileDir = mkdtempSync(path.join(tmpdir(), 'helm-startup-prompts-'));
const ids = {
  codex: '91000000-0000-4000-8000-000000000001',
  codexOff: '91000000-0000-4000-8000-000000000002',
  claudePath: '91000000-0000-4000-8000-000000000003',
  unknown: '91000000-0000-4000-8000-000000000004',
  copilot: '91000000-0000-4000-8000-000000000005',
  claudeSeeded: '91000000-0000-4000-8000-000000000006',
  claudeOwn: '91000000-0000-4000-8000-000000000007',
  codexSeeded: '91000000-0000-4000-8000-000000000008',
  copilotSeeded: '91000000-0000-4000-8000-000000000009',
  claudeTailed: '91000000-0000-4000-8000-00000000000a',
  codexShipped: '91000000-0000-4000-8000-00000000000b',
  codexMixed: '91000000-0000-4000-8000-00000000000c',
  codexTailed: '91000000-0000-4000-8000-00000000000d',
  codexOwn: '91000000-0000-4000-8000-00000000000e',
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
  [ids.codexSeeded]: { id: ids.codexSeeded, name: 'Codex Seeded', displayName: 'Codex Seeded', spawnCommand: 'codex', provider: 'codex', startupPrompts: [{ regex: 'allow\\s+Codex\\s+to\\s+work\\s+in\\s+this\\s+folder' }] },
  [ids.copilotSeeded]: { id: ids.copilotSeeded, name: 'Copilot Seeded', displayName: 'Copilot Seeded', spawnCommand: 'copilot', provider: 'copilot', startupPrompts: [{ regex: 'confirm\\s+folder\\s+trust' }] },
  // The list shipped until Codex 0.178 dropped "Open restricted".
  [ids.codexShipped]: { id: ids.codexShipped, name: 'Codex Shipped', displayName: 'Codex Shipped', spawnCommand: 'codex', provider: 'codex', startupPrompts: [{ regex: 'allow\\s+Codex\\s+to\\s+work\\s+in\\s+this\\s+folder' }, { regex: 'open\\s+restricted' }] },
  [ids.codexMixed]: { id: ids.codexMixed, name: 'Codex Mixed', displayName: 'Codex Mixed', spawnCommand: 'codex', provider: 'codex', startupPrompts: [{ regex: 'my first' }, { regex: 'open\\s+restricted' }, { regex: 'my last' }] },
  [ids.codexTailed]: { id: ids.codexTailed, name: 'Codex Tailed', displayName: 'Codex Tailed', spawnCommand: 'codex', provider: 'codex', startupPrompts: [{ regex: 'my first' }, { regex: 'open\\s+restricted[\\s\\S]{0,300}' }] },
  [ids.codexOwn]: { id: ids.codexOwn, name: 'Codex Own', displayName: 'Codex Own', spawnCommand: 'codex', provider: 'codex', startupPrompts: [{ regex: 'my own rule' }, { regex: 'restricted' }] },
  // Seeded when the rule carried a trailing window (the match had to end the output).
  [ids.claudeTailed]: { id: ids.claudeTailed, name: 'Claude Tailed', displayName: 'Claude Tailed', spawnCommand: 'claude', provider: 'claude', startupPrompts: [LEGACY_TRUST_FOLDER_PROMPT, { regex: `${CLAUDE_FOLDER_TRUST.rule.regex}[\\s\\S]{0,300}` }] },
  [ids.copilot]: { id: ids.copilot, name: 'Copilot Custom', displayName: 'Copilot Custom', spawnCommand: 'copilot --agent' },
}), 'utf8');

const loader = new ConfigLoader(profileDir);
loader.load();

describe('ConfigLoader.getStartupPrompts', () => {
  it('uses the launch command when custom CLI types omit startupPrompts', () => {
    const rules = loader.getStartupPrompts(ids.codex);
    expect(rules.map(rule => rule.regex)).toEqual([
      expect.stringContaining('contents'),
      expect.stringContaining('allow'),
      CODEX_FOLDER_TRUST.rule.regex,
    ]);
    expect(loader.getStartupPrompts(ids.claudePath)[0].regex).toContain('files');
    expect(loader.getStartupPrompts(ids.copilot)[0].regex).toContain('confirm');
    expect(loader.getStartupPrompts(ids.unknown)).toEqual([]);
  });

  it.each([
    ['claude', ids.claudeSeeded, CLAUDE_FOLDER_TRUST],
    ['codex', ids.codexSeeded, CODEX_FOLDER_TRUST],
    ['copilot', ids.copilotSeeded, COPILOT_FOLDER_TRUST],
  ])("adds %s's current folder-trust rule beside a seeded legacy list", (_provider, id, prompt) => {
    const rules = loader.getStartupPrompts(id).map(rule => rule.regex);
    expect(rules).toHaveLength(2);
    expect(rules.at(-1)).toBe(prompt.rule.regex);
  });

  it('replaces a seeded trailing-window rule with the current one, which the folder-trust answer recognises', () => {
    expect(loader.getStartupPrompts(ids.claudeTailed).map(rule => rule.regex))
      .toEqual([LEGACY_TRUST_FOLDER_PROMPT.regex, CLAUDE_FOLDER_TRUST.rule.regex]);
  });

  it('replaces the Codex rule 0.178 broke, once', () => {
    const expected = ['allow\\s+Codex\\s+to\\s+work\\s+in\\s+this\\s+folder', 'trust\\s+and\\s+continue'];
    expect(loader.getStartupPrompts(ids.codexShipped).map(rule => rule.regex)).toEqual(expected);
    const again = new ConfigLoader(profileDir);
    again.load();
    expect(again.getStartupPrompts(ids.codexShipped).map(rule => rule.regex)).toEqual(expected);
  });

  it("replaces only Helm's own old rule in a list the user added to, with or without its trailing window", () => {
    const current = CODEX_FOLDER_TRUST.rule.regex;
    expect(loader.getStartupPrompts(ids.codexMixed).map(rule => rule.regex)).toEqual(['my first', current, 'my last']);
    expect(loader.getStartupPrompts(ids.codexTailed).map(rule => rule.regex)).toEqual(['my first', current]);
  });

  it('leaves a list the user wrote alone', () => {
    expect(loader.getStartupPrompts(ids.codexOwn)).toEqual([{ regex: 'my own rule' }, { regex: 'restricted' }]);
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
