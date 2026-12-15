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
  it('uses the CLI default folder when no env var names one', () => {
    expect(resolveLoginDir('claude', {}, HOME)).toEqual({ dir: join(HOME, '.claude'), isDefault: true, installable: true });
    expect(resolveLoginDir('codex', {}, HOME)).toEqual({ dir: join(HOME, '.codex'), isDefault: true, installable: true });
  });

  it('reads CLAUDE_CONFIG_DIR for claude and CODEX_HOME for codex only', () => {
    expect(resolveLoginDir('claude', { CLAUDE_CONFIG_DIR: WORK }, HOME)).toEqual({ dir: WORK, isDefault: false, installable: true });
    expect(resolveLoginDir('codex', { CODEX_HOME: WORK }, HOME)).toEqual({ dir: WORK, isDefault: false, installable: true });
    // The wrong provider's variable means nothing to this CLI.
    expect(resolveLoginDir('claude', { CODEX_HOME: WORK }, HOME).isDefault).toBe(true);
    expect(resolveLoginDir('codex', { CLAUDE_CONFIG_DIR: WORK }, HOME).isDefault).toBe(true);
  });

  it('has no login-folder variable for copilot', () => {
    expect(resolveLoginDir('copilot', { CLAUDE_CONFIG_DIR: WORK, CODEX_HOME: WORK }, HOME))
      .toEqual({ dir: join(HOME, '.copilot'), isDefault: true, installable: true });
  });

  it('treats blank and whitespace values as unset', () => {
    expect(resolveLoginDir('claude', { CLAUDE_CONFIG_DIR: '' }, HOME).isDefault).toBe(true);
    expect(resolveLoginDir('claude', { CLAUDE_CONFIG_DIR: '   ' }, HOME).isDefault).toBe(true);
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

  it.runIf(process.platform === 'win32')('accepts a drive-letter folder in either slash spelling', () => {
    expect(resolveLoginDir('claude', { CLAUDE_CONFIG_DIR: 'D:\\accounts\\work' }, HOME).installable).toBe(true);
    expect(resolveLoginDir('claude', { CLAUDE_CONFIG_DIR: 'D:/accounts/work' }, HOME).installable).toBe(true);
  });

  it('says why a folder is refused, so the pane can show it', () => {
    expect(resolveLoginDir('claude', { CLAUDE_CONFIG_DIR: 'accounts/work' }, HOME).reason).toMatch(/absolute/i);
  });
});

describe('groupLoginFolders', () => {
  it('always lists the default folder of every provider, even with no CLI types', () => {
    const groups = groupLoginFolders([], HOME, {});

    expect(groups.map(g => [g.provider, g.dir, g.isDefault])).toEqual([
      ['claude', join(HOME, '.claude'), true],
      ['codex', join(HOME, '.codex'), true],
      ['copilot', join(HOME, '.copilot'), true],
    ]);
    expect(groups.every(g => g.cliTypes.length === 0)).toBe(true);
  });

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

  it('puts a CLI type on the default folder when its env spells the default path out', () => {
    const groups = groupLoginFolders([
      cliType('explicit', 'claude', { CLAUDE_CONFIG_DIR: join(HOME, '.claude') }),
    ], HOME, {});

    const claude = groups.filter(g => g.provider === 'claude');
    expect(claude).toHaveLength(1);
    expect(claude[0].cliTypes.map(t => t.id)).toEqual(['explicit']);
  });

  it('keeps the same path under two providers as two folders — a folder is per provider', () => {
    const groups = groupLoginFolders([
      cliType('c', 'claude', { CLAUDE_CONFIG_DIR: WORK }),
      cliType('x', 'codex', { CODEX_HOME: WORK }),
    ], HOME, {});

    expect(groups.filter(g => g.dir === WORK).map(g => g.provider)).toEqual(['claude', 'codex']);
  });

  it('carries the label next to the id so a UI row can name the tool', () => {
    const groups = groupLoginFolders([
      { id: 'uuid-1', label: 'Claude (work)', provider: 'claude', env: { CLAUDE_CONFIG_DIR: WORK } },
    ], HOME, {});

    expect(groups.find(g => g.dir === WORK)?.cliTypes).toEqual([{ id: 'uuid-1', label: 'Claude (work)' }]);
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

  it('marks a relative folder not installable instead of dropping the CLI type', () => {
    const groups = groupLoginFolders([cliType('rel', 'codex', { CODEX_HOME: 'rel/codex' })], HOME, {});

    const rel = groups.find(g => !g.isDefault);
    expect(rel).toMatchObject({ provider: 'codex', dir: 'rel/codex', installable: false });
    expect(rel?.cliTypes.map(t => t.id)).toEqual(['rel']);
  });
});

describe('loginEnvFor', () => {
  it('lets the CLI type\'s own value win over the process env, even when blank', () => {
    expect(loginEnvFor('claude', { CLAUDE_CONFIG_DIR: SIDE }, { CLAUDE_CONFIG_DIR: WORK })).toEqual({ CLAUDE_CONFIG_DIR: SIDE });
    expect(loginEnvFor('claude', { CLAUDE_CONFIG_DIR: '' }, { CLAUDE_CONFIG_DIR: WORK })).toEqual({ CLAUDE_CONFIG_DIR: '' });
    expect(loginEnvFor('claude', {}, { CLAUDE_CONFIG_DIR: WORK })).toEqual({ CLAUDE_CONFIG_DIR: WORK });
  });

  it('carries nothing for copilot, which has no login-folder variable', () => {
    expect(loginEnvFor('copilot', { CLAUDE_CONFIG_DIR: WORK }, { CLAUDE_CONFIG_DIR: WORK })).toEqual({});
  });
});
