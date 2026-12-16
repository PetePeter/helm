import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureCodexFolderTrusted } from '../../src/session/codex-folder-trust.js';

const home = () => mkdtempSync(join(tmpdir(), 'codex-trust-'));
const WORKTREE = 'x:\\coding\\timbre.helm-worktrees\\P-2571-sip';

describe('ensureCodexFolderTrusted', () => {
  it('adds a trusted entry for a folder codex has never seen, creating config.toml', () => {
    const dir = home();
    expect(ensureCodexFolderTrusted(dir, WORKTREE)).toBe(true);
    expect(readFileSync(join(dir, 'config.toml'), 'utf8'))
      .toBe(`[projects.'x:\\coding\\timbre.helm-worktrees\\P-2571-sip']\ntrust_level = "trusted"\n`);
  });

  it('appends after existing settings without touching them', () => {
    const dir = home();
    writeFileSync(join(dir, 'config.toml'), 'model = "gpt"\n[projects.\'x:\\coding\\timbre\']\ntrust_level = "trusted"', 'utf8');
    ensureCodexFolderTrusted(dir, WORKTREE);
    expect(readFileSync(join(dir, 'config.toml'), 'utf8')).toBe(
      'model = "gpt"\n[projects.\'x:\\coding\\timbre\']\ntrust_level = "trusted"\n'
      + `\n[projects.'${WORKTREE}']\ntrust_level = "trusted"\n`);
  });

  it('leaves an existing entry alone, whatever its trust level and quoting', () => {
    const dir = home();
    const original = `[projects."x:\\\\coding\\\\timbre.helm-worktrees\\\\P-2571-sip"]\ntrust_level = "untrusted"\n`;
    writeFileSync(join(dir, 'config.toml'), original, 'utf8');
    expect(ensureCodexFolderTrusted(dir, WORKTREE)).toBe(false);
    expect(readFileSync(join(dir, 'config.toml'), 'utf8')).toBe(original);
  });

  it('is idempotent', () => {
    const dir = home();
    ensureCodexFolderTrusted(dir, WORKTREE);
    expect(ensureCodexFolderTrusted(dir, WORKTREE)).toBe(false);
  });

  it('uses a basic-string key when the path holds a single quote', () => {
    const dir = home();
    ensureCodexFolderTrusted(dir, "x:\\it's");
    expect(readFileSync(join(dir, 'config.toml'), 'utf8')).toBe(`[projects."x:\\\\it's"]\ntrust_level = "trusted"\n`);
  });
});
