/**
 * Login folders — which config folder each CLI type's sessions actually log in
 * under. A second Claude/Codex account is the SAME CLI under a different
 * CLAUDE_CONFIG_DIR / CODEX_HOME, and hooks live in that folder, so install
 * state is a fact about the folder, not about the provider.
 */

import { describe, expect, it } from 'vitest';
import { join, resolve } from 'node:path';
import { groupLoginFolders, loginEnvFor, resolveLoginDir, type LoginFolderCliType } from '../../../src/session/hooks/login-folders';

const HOME = resolve('/home/tester');
const WORK = resolve('/accounts/work');
const SIDE = resolve('/accounts/side');

function cliType(id: string, provider: LoginFolderCliType['provider'], env: Record<string, string> = {}): LoginFolderCliType {
  return { id, label: id, provider, env };
}

describe('resolveLoginDir', () => {
  it('reads CLAUDE_CONFIG_DIR for claude and CODEX_HOME for codex only', () => {
    expect(resolveLoginDir('claude', { CLAUDE_CONFIG_DIR: WORK }, HOME)).toEqual({ dir: WORK, isDefault: false, installable: true });
    expect(resolveLoginDir('codex', { CODEX_HOME: WORK }, HOME)).toEqual({ dir: WORK, isDefault: false, installable: true });
    // The wrong provider's variable means nothing to this CLI.
    expect(resolveLoginDir('claude', { CODEX_HOME: WORK }, HOME).isDefault).toBe(true);
    expect(resolveLoginDir('codex', { CLAUDE_CONFIG_DIR: WORK }, HOME).isDefault).toBe(true);
  });

  it('recognises the default path written out, with a trailing separator, as the default', () => {
    expect(resolveLoginDir('claude', { CLAUDE_CONFIG_DIR: join(HOME, '.claude') + '/' }, HOME).isDefault).toBe(true);
  });

  it('refuses a relative folder: the CLI resolves it against its own cwd, which Helm cannot know', () => {
    const result = resolveLoginDir('claude', { CLAUDE_CONFIG_DIR: 'accounts/work' }, HOME);
    expect(result.installable).toBe(false);
    expect(result.isDefault).toBe(false);
  });
});

describe('resolveLoginDir: only a real, fully qualified folder is installable', () => {
  const refused = (value: string) => {
    const result = resolveLoginDir('claude', { CLAUDE_CONFIG_DIR: value }, HOME);
    return result.installable === false && result.isDefault === false && typeof result.reason === 'string';
  };

  it('refuses a drive or filesystem root: hooks do not belong at the top of a volume', () => {
    expect(refused(resolve('/'))).toBe(true);
  });

  it.runIf(process.platform === 'win32')('refuses a drive root, a drive-relative path, and a rooted path with no drive', () => {
    expect(refused('D:\\')).toBe(true);
    expect(refused('D:/')).toBe(true);
    expect(refused('D:claude')).toBe(true); // relative to the drive's own cwd
    expect(refused('\\claude-home')).toBe(true); // Windows calls this absolute; it names no drive
  });

  it.runIf(process.platform === 'win32')('refuses a UNC share: a network folder is not one Helm writes hooks into', () => {
    expect(refused('\\\\fileserver\\share\\claude')).toBe(true);
    expect(refused('//fileserver/share/claude')).toBe(true);
  });
});

describe('groupLoginFolders', () => {
  it('groups CLI types that share a folder, and splits those that do not', () => {
    const groups = groupLoginFolders([
      cliType('claude-main', 'claude'),
      cliType('claude-yolo', 'claude'),
      cliType('claude-work-a', 'claude', { CLAUDE_CONFIG_DIR: WORK }),
      cliType('claude-work-b', 'claude', { CLAUDE_CONFIG_DIR: WORK }),
      cliType('claude-side', 'claude', { CLAUDE_CONFIG_DIR: SIDE }),
    ], HOME, {});

    const claude = groups.filter(g => g.provider === 'claude');
    expect(claude.map(g => [g.dir, g.cliTypes.map(t => t.id)])).toEqual([
      [join(HOME, '.claude'), ['claude-main', 'claude-yolo']],
      [WORK, ['claude-work-a', 'claude-work-b']],
      [SIDE, ['claude-side']],
    ]);
  });

  it('keeps the same path under two providers as two folders — a folder is per provider', () => {
    const groups = groupLoginFolders([
      cliType('c', 'claude', { CLAUDE_CONFIG_DIR: WORK }),
      cliType('x', 'codex', { CODEX_HOME: WORK }),
    ], HOME, {});

    expect(groups.filter(g => g.dir === WORK).map(g => g.provider)).toEqual(['claude', 'codex']);
  });

  it('falls back to the Helm process env, because a spawned CLI inherits it — but a CLI type env wins, even blank', () => {
    const base = { CLAUDE_CONFIG_DIR: WORK };
    const groups = groupLoginFolders([
      cliType('inherits', 'claude'),
      cliType('overrides', 'claude', { CLAUDE_CONFIG_DIR: SIDE }),
      cliType('blank', 'claude', { CLAUDE_CONFIG_DIR: '' }),
    ], HOME, base);

    const byDir = (dir: string) => groups.find(g => g.dir === dir)?.cliTypes.map(t => t.id);
    expect(byDir(WORK)).toEqual(['inherits']);
    expect(byDir(SIDE)).toEqual(['overrides']);
    expect(byDir(join(HOME, '.claude'))).toEqual(['blank']);
  });
});

describe('loginEnvFor', () => {
  it('lets the CLI type\'s own value win over the process env, even when blank', () => {
    expect(loginEnvFor('claude', { CLAUDE_CONFIG_DIR: SIDE }, { CLAUDE_CONFIG_DIR: WORK })).toEqual({ CLAUDE_CONFIG_DIR: SIDE });
    expect(loginEnvFor('claude', { CLAUDE_CONFIG_DIR: '' }, { CLAUDE_CONFIG_DIR: WORK })).toEqual({ CLAUDE_CONFIG_DIR: '' });
    expect(loginEnvFor('claude', {}, { CLAUDE_CONFIG_DIR: WORK })).toEqual({ CLAUDE_CONFIG_DIR: WORK });
  });
});
