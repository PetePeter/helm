/**
 * HookInstaller — system-wide CLI hook install, against a real filesystem.
 *
 * Every test runs in a throwaway temp dir standing in for the user's HOME, so
 * the reads and writes are real: what these tests prove about merging,
 * idempotency and reversibility is what the user's ~/.claude/settings.json
 * experiences. Only the interpreter probe is faked (injected runCommand) —
 * the shim itself has its own test.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  installCliHooks,
  readHookIntegrationStatus,
  uninstallCliHooks,
  type HookInstallerDeps,
} from '../../../src/session/hooks/hook-installer';
import type { CliHooksIntegration } from '../../../src/config/loader';
import { logger } from '../../../src/utils/logger.js';

let home: string;
let shimPath: string;

const CLAUDE: CliHooksIntegration = {
  provider: 'claude',
  configPath: '~/.claude/settings.json',
  events: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PreCompact', 'Stop'],
};
const CODEX: CliHooksIntegration = {
  provider: 'codex',
  configPath: '~/.codex/hooks.json',
  events: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PreCompact', 'Stop'],
};
const COPILOT: CliHooksIntegration = {
  provider: 'copilot',
  configPath: '~/.copilot/hooks/helm.json',
  events: ['sessionStart', 'userPromptSubmitted', 'userPromptTransformed', 'preToolUse', 'postToolUse', 'preCompact', 'agentStop'],
};

/** Deps with an interpreter probe that always finds `python`. */
function depsWithPython(): HookInstallerDeps {
  return {
    homeDir: () => home,
    shimPath,
    runCommand: async (command) =>
      command === 'python' ? { code: 0 } : { code: 1 },
  };
}

/** Deps whose probe finds no interpreter at all. */
function depsWithoutPython(): HookInstallerDeps {
  return {
    homeDir: () => home,
    shimPath,
    runCommand: async () => ({ code: 127 }),
  };
}

function readJson(rel: string): any {
  return JSON.parse(readFileSync(join(home, rel), 'utf8'));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'helm-hooks-'));
  shimPath = join(home, 'AppData', 'Roaming', 'Helm', 'config', 'hooks', 'helm-hook-shim.py');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('installCliHooks (Claude settings.json)', () => {
  it('writes nothing and reports interpreter-missing when the probe fails', async () => {
    const result = await installCliHooks(CLAUDE, depsWithoutPython());

    expect(result).toEqual({ status: 'interpreter-missing', written: false });
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
  });

  it('writes only the Helm block into a settings.json holding unrelated user keys, which survive verbatim', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { allow: ['Bash(npm test)'] }, model: 'opus' }),
    );

    const result = await installCliHooks(CLAUDE, depsWithPython());

    expect(result).toMatchObject({ status: 'installed', written: true });
    const settings = readJson('.claude/settings.json');
    expect(settings.permissions).toEqual({ allow: ['Bash(npm test)'] });
    expect(settings.model).toBe('opus');
    expect(Object.keys(settings.hooks)).toEqual(CLAUDE.events);
    const group = settings.hooks.PreToolUse[0];
    expect(group.matcher).toBe('*');
    expect(group.hooks[0].type).toBe('command');
    // Claude shells out, so the shim path is always quoted — robust against
    // any path the shell would otherwise split or reinterpret.
    expect(group.hooks[0].command).toBe(`python "${shimPath}" claude PreToolUse`);
    expect(group.hooks[0].timeout).toBe(10);
  });

  it('wraps an existing Claude statusline, keeps its options, and restores it on uninstall', async () => {
    const originalStatusLine = {
      type: 'command',
      command: 'node "C:/tools/my statusline.js"',
      padding: 2,
      refreshInterval: 5,
    };
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ statusLine: originalStatusLine }));
    const backupPath = join(home, 'AppData', 'Roaming', 'Helm', 'config', 'hooks', 'helm-claude-statusline.json');

    const installed = await installCliHooks(CLAUDE, depsWithPython());

    expect(installed).toMatchObject({ status: 'installed', written: true });
    const settings = readJson('.claude/settings.json');
    expect(settings.statusLine).toEqual({ ...originalStatusLine, command: `python "${shimPath}" statusline` });
    expect(readJson('AppData/Roaming/Helm/config/hooks/helm-claude-statusline.json'))
      .toEqual({ command: originalStatusLine.command });
    expect(await readHookIntegrationStatus(CLAUDE, depsWithPython())).toBe('installed');

    expect((await installCliHooks(CLAUDE, depsWithPython())).written).toBe(false);
    expect(uninstallCliHooks(CLAUDE, depsWithPython()).changed).toBe(true);
    expect(readJson('.claude/settings.json')).toEqual({ statusLine: originalStatusLine });
    expect(existsSync(backupPath)).toBe(false);
  });

  it('recovers an existing Helm statusline wrapper when its saved original command is missing', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({
      statusLine: { type: 'command', command: `python "${shimPath}" statusline` },
    }));

    const installed = await installCliHooks(CLAUDE, depsWithPython());
    expect(installed.status).toBe('installed');
    expect(await readHookIntegrationStatus(CLAUDE, depsWithPython())).toBe('installed');

    expect(uninstallCliHooks(CLAUDE, depsWithPython()).changed).toBe(true);
    expect(readJson('.claude/settings.json').statusLine).toBeUndefined();
  });

  it('leaves user-owned hook entries on the same events untouched', async () => {
    const userGroup = { matcher: 'Bash', hooks: [{ type: 'command', command: 'C:/tools/mine.sh' }] };
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [userGroup] } }));

    await installCliHooks(CLAUDE, depsWithPython());

    const groups = readJson('.claude/settings.json').hooks.PreToolUse;
    expect(groups).toHaveLength(2);
    expect(groups).toContainEqual(userGroup);
  });

  it('is idempotent: re-install on an already-current file is a no-op', async () => {
    await installCliHooks(CLAUDE, depsWithPython());
    const before = readFileSync(join(home, '.claude', 'settings.json'), 'utf8');

    const again = await installCliHooks(CLAUDE, depsWithPython());

    expect(again).toMatchObject({ status: 'installed', written: false });
    expect(readFileSync(join(home, '.claude', 'settings.json'), 'utf8')).toBe(before);
  });
});

describe('installCliHooks (Codex hooks.json / Copilot helm.json)', () => {
  it('writes the Codex matcher-group shape', async () => {
    await installCliHooks(CODEX, depsWithPython());

    const hooks = readJson('.codex/hooks.json');
    expect(Object.keys(hooks.hooks)).toEqual(CODEX.events);
    expect(hooks.hooks.PreToolUse[0].hooks[0].command).toBe(`python ${shimPath} codex PreToolUse`);
  });

  it('writes the Copilot flat-entry shape with version 1 into the Helm-owned file', async () => {
    await installCliHooks(COPILOT, depsWithPython());

    const file = readJson('.copilot/hooks/helm.json');
    expect(file.version).toBe(1);
    expect(Object.keys(file.hooks)).toEqual(COPILOT.events);
    const entry = file.hooks.agentStop[0];
    expect(entry.type).toBe('command');
    expect(entry.command).toBe(`python "${shimPath}" copilot agentStop`);
    expect(entry.timeoutSec).toBe(10);
  });
});

describe('hook command quoting', () => {
  it('always quotes the shim path for shell-run providers (claude, copilot), never for codex', async () => {
    expect(shimPath).not.toMatch(/\s/);
    await installCliHooks(CLAUDE, depsWithPython());
    await installCliHooks(COPILOT, depsWithPython());
    await installCliHooks(CODEX, depsWithPython());

    expect(readJson('.claude/settings.json').hooks.Stop[0].hooks[0].command).toContain(`"${shimPath}"`);
    expect(readJson('.copilot/hooks/helm.json').hooks.agentStop[0].command).toContain(`"${shimPath}"`);
    expect(readJson('.codex/hooks.json').hooks.Stop[0].hooks[0].command).not.toContain('"');
  });

  it('replaces an existing unquoted Helm entry with the quoted one instead of duplicating it', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({
        hooks: {
          Stop: [{ matcher: '*', hooks: [{ type: 'command', command: `python ${shimPath} claude Stop`, timeout: 10 }] }],
        },
      }),
    );

    const result = await installCliHooks(CLAUDE, depsWithPython());

    expect(result).toMatchObject({ status: 'installed', written: true });
    const groups = readJson('.claude/settings.json').hooks.Stop;
    expect(groups).toHaveLength(1);
    expect(groups[0].hooks[0].command).toBe(`python "${shimPath}" claude Stop`);
  });

  it('rewrites a legacy fully-quoted install to the unquoted form (self-healing)', async () => {
    // Old Helm wrote fully-quoted commands; codex spawns hooks with no shell
    // quote handling, so those died with "Hook failed, exit 1". Reinstalling
    // over a machine that still carries the old format must heal the file.
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(
      join(home, '.codex', 'hooks.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [{
            matcher: '*',
            hooks: [{ type: 'command', command: `"python" "${shimPath}" codex SessionStart`, timeout: 10 }],
          }],
        },
      }),
    );

    const result = await installCliHooks(CODEX, depsWithPython());

    expect(result).toMatchObject({ status: 'installed', written: true });
    const hooks = readJson('.codex/hooks.json');
    for (const event of CODEX.events) {
      const groups = hooks.hooks[event];
      const commands = groups.flatMap((g: any) => g.hooks.map((h: any) => h.command));
      expect(commands).toContain(`python ${shimPath} codex ${event}`);
    }
  });

  it('flags a spaced shim path for codex, which cannot spawn quoted hook programs', async () => {
    vi.mocked(logger.warn).mockClear();
    const spaced: HookInstallerDeps = {
      homeDir: () => home,
      shimPath: join(home, 'My Tools', 'helm-hook-shim.py'),
      runCommand: async (command) => (command === 'python' ? { code: 0 } : { code: 1 }),
    };

    await installCliHooks(CODEX, spaced);

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('spaces'));
  });
});

describe('uninstallCliHooks', () => {
  it('removes only the Helm block; user keys and user hooks survive', async () => {
    const userGroup = { matcher: 'Bash', hooks: [{ type: 'command', command: 'C:/tools/mine.sh' }] };
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ model: 'opus', hooks: { PreToolUse: [userGroup], Stop: [] } }),
    );
    await installCliHooks(CLAUDE, depsWithPython());

    const result = uninstallCliHooks(CLAUDE, depsWithPython());

    expect(result.changed).toBe(true);
    const settings = readJson('.claude/settings.json');
    expect(settings.model).toBe('opus');
    expect(settings.hooks.PreToolUse).toEqual([userGroup]);
    // The user's `Stop: []` carried no hooks, so the emptied key is dropped
    // with Helm's — an empty array holds nothing of the user's to preserve.
    expect(settings.hooks.Stop).toBeUndefined();
    expect(Object.keys(settings.hooks)).toEqual(['PreToolUse']);
  });

  it('keeps the Helm-owned Copilot file when the user added their own entries', async () => {
    await installCliHooks(COPILOT, depsWithPython());
    const path = join(home, '.copilot', 'hooks', 'helm.json');
    const file = readJson('.copilot/hooks/helm.json');
    file.hooks.sessionStart.push({ type: 'prompt', prompt: 'Review TODOs' });
    writeFileSync(path, JSON.stringify(file, null, 2));

    uninstallCliHooks(COPILOT, depsWithPython());

    const kept = readJson('.copilot/hooks/helm.json');
    expect(kept.hooks.sessionStart).toEqual([{ type: 'prompt', prompt: 'Review TODOs' }]);
  });
});

describe('per login folder (CLAUDE_CONFIG_DIR / CODEX_HOME)', () => {
  const hooksDir = () => join(home, 'AppData', 'Roaming', 'Helm', 'config', 'hooks');
  let work: string;

  beforeEach(() => {
    work = join(home, 'accounts', 'work');
  });

  it('installs into the given Claude folder and leaves the default folder untouched', async () => {
    const result = await installCliHooks(CLAUDE, depsWithPython(), work);

    expect(result).toMatchObject({ status: 'installed', written: true });
    const settings = JSON.parse(readFileSync(join(work, 'settings.json'), 'utf8'));
    expect(Object.keys(settings.hooks)).toEqual(CLAUDE.events);
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
  });

  it('is idempotent per folder and keeps the user\'s own hooks and keys in it', async () => {
    const userGroup = { matcher: 'Bash', hooks: [{ type: 'command', command: 'C:/tools/mine.sh' }] };
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, 'settings.json'), JSON.stringify({ model: 'sonnet', hooks: { PreToolUse: [userGroup] } }));

    await installCliHooks(CLAUDE, depsWithPython(), work);
    const before = readFileSync(join(work, 'settings.json'), 'utf8');
    const again = await installCliHooks(CLAUDE, depsWithPython(), work);

    expect(again).toMatchObject({ status: 'installed', written: false });
    expect(readFileSync(join(work, 'settings.json'), 'utf8')).toBe(before);
    const settings = JSON.parse(before);
    expect(settings.model).toBe('sonnet');
    expect(settings.hooks.PreToolUse).toContainEqual(userGroup);
  });

  it('uninstalls from one folder without touching the other', async () => {
    await installCliHooks(CLAUDE, depsWithPython());
    await installCliHooks(CLAUDE, depsWithPython(), work);

    expect(uninstallCliHooks(CLAUDE, depsWithPython(), work).changed).toBe(true);

    expect(await readHookIntegrationStatus(CLAUDE, depsWithPython(), undefined, work)).toBe('not-installed');
    expect(await readHookIntegrationStatus(CLAUDE, depsWithPython())).toBe('installed');
  });

  describe('a Helm statusline wrapper that names another backup (copied settings file, moved or re-spelled folder)', () => {
    const original = { type: 'command', command: 'node main-status.js', padding: 1 };
    const backupFile = (name: string) => join(hooksDir(), name);
    const writeBackup = (name: string, command: string) => {
      mkdirSync(hooksDir(), { recursive: true });
      writeFileSync(backupFile(name), JSON.stringify({ command }));
    };
    const statuslineOf = (dir: string) => JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).statusLine;

    it('carries the original over to the folder\'s own backup when the wrapper came from the default folder', async () => {
      // settings.json copied from the main account: its wrapper has no argument.
      writeBackup('helm-claude-statusline.json', original.command);
      mkdirSync(work, { recursive: true });
      writeFileSync(join(work, 'settings.json'), JSON.stringify({ statusLine: { ...original, command: `python "${shimPath}" statusline` } }));

      await installCliHooks(CLAUDE, depsWithPython(), work);
      uninstallCliHooks(CLAUDE, depsWithPython(), work);

      expect(statuslineOf(work)).toEqual({ ...original, command: original.command });
      // The main account's own backup is untouched.
      expect(JSON.parse(readFileSync(backupFile('helm-claude-statusline.json'), 'utf8')).command).toBe(original.command);
    });

    it('carries the original over from a backup named by an old argument', async () => {
      writeBackup('helm-claude-statusline-aaaaaaaaaa.json', original.command);
      mkdirSync(work, { recursive: true });
      writeFileSync(join(work, 'settings.json'), JSON.stringify({
        statusLine: { ...original, command: `python "${shimPath}" statusline helm-claude-statusline-aaaaaaaaaa.json` },
      }));

      await installCliHooks(CLAUDE, depsWithPython(), work);
      expect(await readHookIntegrationStatus(CLAUDE, depsWithPython(), undefined, work)).toBe('installed');
      uninstallCliHooks(CLAUDE, depsWithPython(), work);

      expect(statuslineOf(work).command).toBe(original.command);
    });

    it('uninstall restores the original from the backup the wrapper names, even when the folder\'s own backup is absent', async () => {
      writeBackup('helm-claude-statusline-bbbbbbbbbb.json', original.command);
      mkdirSync(work, { recursive: true });
      writeFileSync(join(work, 'settings.json'), JSON.stringify({
        statusLine: { ...original, command: `python "${shimPath}" statusline helm-claude-statusline-bbbbbbbbbb.json` },
      }));

      expect(uninstallCliHooks(CLAUDE, depsWithPython(), work).changed).toBe(true);

      expect(statuslineOf(work).command).toBe(original.command);
    });

    it('still drops a wrapper that never had an original anywhere', async () => {
      mkdirSync(work, { recursive: true });
      writeFileSync(join(work, 'settings.json'), JSON.stringify({
        statusLine: { type: 'command', command: `python "${shimPath}" statusline helm-claude-statusline-cccccccccc.json` },
      }));

      uninstallCliHooks(CLAUDE, depsWithPython(), work);

      expect(JSON.parse(readFileSync(join(work, 'settings.json'), 'utf8')).statusLine).toBeUndefined();
    });
  });

  it('refuses a relative folder: the CLI resolves it against its own cwd, not Helm\'s', async () => {
    await expect(installCliHooks(CLAUDE, depsWithPython(), 'accounts/work')).rejects.toThrow(/absolute/);
    await expect(readHookIntegrationStatus(CLAUDE, depsWithPython(), undefined, 'accounts/work')).rejects.toThrow(/absolute/);
  });

  it('keeps one statusline backup per folder, so two accounts restore their own original', async () => {
    const mainStatus = { type: 'command', command: 'node main-status.js' };
    const workStatus = { type: 'command', command: 'node work-status.js' };
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ statusLine: mainStatus }));
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, 'settings.json'), JSON.stringify({ statusLine: workStatus }));

    await installCliHooks(CLAUDE, depsWithPython());
    await installCliHooks(CLAUDE, depsWithPython(), work);

    // The default folder keeps the historical backup name the shim already reads.
    expect(JSON.parse(readFileSync(join(hooksDir(), 'helm-claude-statusline.json'), 'utf8')).command).toBe(mainStatus.command);
    const workCommand = JSON.parse(readFileSync(join(work, 'settings.json'), 'utf8')).statusLine.command as string;
    const backupName = workCommand.match(/statusline (helm-claude-statusline-[0-9a-f]+\.json)$/)?.[1];
    expect(backupName).toBeTruthy();
    expect(JSON.parse(readFileSync(join(hooksDir(), backupName!), 'utf8')).command).toBe(workStatus.command);
    expect(await readHookIntegrationStatus(CLAUDE, depsWithPython(), undefined, work)).toBe('installed');

    uninstallCliHooks(CLAUDE, depsWithPython(), work);
    expect(JSON.parse(readFileSync(join(work, 'settings.json'), 'utf8')).statusLine).toEqual(workStatus);
    expect(existsSync(join(hooksDir(), backupName!))).toBe(false);
    // The default folder's wrapper and backup are still in place.
    expect(existsSync(join(hooksDir(), 'helm-claude-statusline.json'))).toBe(true);
    expect(readJson('.claude/settings.json').statusLine.command).toBe(`python "${shimPath}" statusline`);
  });
});

describe('readHookIntegrationStatus', () => {
  it('reports outdated when the on-disk command no longer matches the probed interpreter', async () => {
    await installCliHooks(CLAUDE, depsWithPython());

    const newShim: HookInstallerDeps = {
      homeDir: () => home,
      shimPath,
      runCommand: async (command) =>
        command === 'py' ? { code: 0 } : { code: 1 },
    };
    expect(await readHookIntegrationStatus(CLAUDE, newShim)).toBe('outdated');
  });

  it('reports outdated when an event is missing from the installed set', async () => {
    await installCliHooks(CLAUDE, depsWithPython());
    const path = join(home, '.claude', 'settings.json');
    const settings = readJson('.claude/settings.json');
    delete settings.hooks.PreCompact;
    writeFileSync(path, JSON.stringify(settings, null, 2));

    expect(await readHookIntegrationStatus(CLAUDE, depsWithPython())).toBe('outdated');
  });
});

describe.runIf(process.platform === 'win32')('native shim', () => {
  it('runs the native shim with no interpreter when it was built, replacing the Python entries', async () => {
    await installCliHooks(CLAUDE, depsWithPython());
    mkdirSync(join(shimPath, '..'), { recursive: true });
    const native = join(shimPath, '..', 'helm-hook.exe');
    writeFileSync(native, '');

    const result = await installCliHooks(CLAUDE, depsWithPython());

    expect(result).toEqual({ status: 'installed', written: true });
    const groups = readJson('.claude/settings.json').hooks.Stop;
    expect(groups).toHaveLength(1);
    expect(groups[0].hooks[0].command).toBe(`"${native}" claude Stop`);
    expect(await readHookIntegrationStatus(CLAUDE, depsWithPython())).toBe('installed');
  });

  it('prefixes the Copilot native command with PowerShell\'s call operator', async () => {
    mkdirSync(join(shimPath, '..'), { recursive: true });
    const native = join(shimPath, '..', 'helm-hook.exe');
    writeFileSync(native, '');

    await installCliHooks(COPILOT, depsWithPython());

    // Copilot runs hooks through PowerShell: a leading quoted path is a string
    // literal there, the next word a parse error, exit 1 — a denied tool call.
    expect(readJson('.copilot/hooks/helm.json').hooks.agentStop[0].command).toBe(`& "${native}" copilot agentStop`);
    expect(await readHookIntegrationStatus(COPILOT, depsWithPython())).toBe('installed');
  });

  it('uninstall removes native-shim entries too', async () => {
    mkdirSync(join(shimPath, '..'), { recursive: true });
    writeFileSync(join(shimPath, '..', 'helm-hook.exe'), '');
    await installCliHooks(CODEX, depsWithPython());

    expect(uninstallCliHooks(CODEX, depsWithPython()).changed).toBe(true);
    expect(readJson('.codex/hooks.json').hooks).toBeUndefined();
  });
});
