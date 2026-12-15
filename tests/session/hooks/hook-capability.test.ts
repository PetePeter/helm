/**
 * The G4 rules-via-hooks capability check — the ONE decision both delivery
 * paths share (MCP session_send_text and remote chat delivery).
 *
 * Fake status readers return canned integration states; what is under test is
 * the decision logic: provider must be one that can inject on UserPromptSubmit,
 * the hook block must be present on disk, and any failure degrades to "no" —
 * the prepended header, which is today's behaviour and must stay it.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHooksInstalledFn, createRulesViaHooksFn } from '../../../src/session/hooks/hook-capability';
import { installCliHooks, readHookIntegrationStatus, type HookInstallerDeps } from '../../../src/session/hooks/hook-installer';
import { getHookProviderConfig } from '../../../src/session/hooks/hook-providers';
import { loginEnvFor, resolveLoginDir } from '../../../src/session/hooks/login-folders';
import type { CliHooksIntegration } from '../../../src/config/loader';

const CLAUDE: CliHooksIntegration = { provider: 'claude', configPath: '~/.claude/settings.json', events: ['UserPromptSubmit'] };
const CODEX: CliHooksIntegration = { provider: 'codex', configPath: '~/.codex/config.toml', events: ['UserPromptSubmit'] };
const COPILOT: CliHooksIntegration = { provider: 'copilot', configPath: '~/.copilot/hooks.json', events: ['UserPromptSubmit'] };

const session = (cliType: string) =>
  ({ id: 's1', name: 'worker', cliType, processId: 1 }) as Parameters<ReturnType<typeof createRulesViaHooksFn>>[0];

describe('createRulesViaHooksFn', () => {
  it('says yes for claude with hooks installed', async () => {
    const fn = createRulesViaHooksFn(
      (cliType) => (cliType === 'claude-code' ? { hooks: CLAUDE } : null),
      async () => 'installed',
    );
    expect(await fn(session('claude-code'))).toBe(true);
  });

  it('resolves the provider from the top-level field alone — custom CLI types carry no hooks block', async () => {
    let consulted = 0;
    const fn = createRulesViaHooksFn(
      (cliType) => {
        consulted += 1;
        return cliType === 'custom-uuid' ? { provider: 'claude' } : null;
      },
      async () => 'installed',
    );
    expect(await fn(session('custom-uuid'))).toBe(true);
    // The status read still happened — provider resolved without a hooks block.
    expect(consulted).toBe(1);
  });

  it('prefers the top-level provider over the legacy hooks block', async () => {
    // Contrived but decisive: the mapping is the newer, authoritative source.
    const fn = createRulesViaHooksFn(
      () => ({ provider: 'copilot', hooks: CLAUDE }),
      async () => 'installed',
    );
    expect(await fn(session('weird'))).toBe(false);
  });

  it('says yes for codex with hooks merely outdated — a stale block still injects', async () => {
    const fn = createRulesViaHooksFn(
      () => ({ hooks: CODEX }),
      async () => 'outdated',
    );
    expect(await fn(session('codex'))).toBe(true);
  });

  it('says no for copilot even when installed — it drops UserPromptSubmit output', async () => {
    const fn = createRulesViaHooksFn(
      () => ({ hooks: COPILOT }),
      async () => 'installed',
    );
    expect(await fn(session('copilot-cli'))).toBe(false);
  });

  it('says no when the block is absent or the interpreter is missing', async () => {
    for (const status of ['not-installed', 'interpreter-missing'] as const) {
      const fn = createRulesViaHooksFn(
        () => ({ hooks: CLAUDE }),
        async () => status,
      );
      expect(await fn(session('claude-code')), status).toBe(false);
    }
  });

  it('says no for a CLI type with no hooks entry, without consulting disk', async () => {
    let consulted = 0;
    const fn = createRulesViaHooksFn(
      () => ({ name: 'cmd', hooks: undefined }),
      async () => {
        consulted += 1;
        return 'installed';
      },
    );
    expect(await fn(session('cmd'))).toBe(false);
    expect(consulted).toBe(0);
  });

  it('says no for an unknown CLI type', async () => {
    const fn = createRulesViaHooksFn(
      () => null,
      async () => 'installed',
    );
    expect(await fn(session('ghost'))).toBe(false);
  });

  it('says no when reading the status throws — prepend as today, never break delivery', async () => {
    const fn = createRulesViaHooksFn(
      () => ({ hooks: CLAUDE }),
      async () => {
        throw new Error('disk on fire');
      },
    );
    expect(await fn(session('claude-code'))).toBe(false);
  });
});

describe('createHooksInstalledFn', () => {
  it('says yes for copilot when installed — its hooks still report activity, only injection is dropped', async () => {
    const fn = createHooksInstalledFn(() => ({ hooks: COPILOT }), async () => 'installed');
    expect(await fn('copilot-cli')).toBe(true);
  });

  it('says no when not installed, unmapped, or the read fails', async () => {
    expect(await createHooksInstalledFn(() => ({ hooks: CLAUDE }), async () => 'not-installed')('c')).toBe(false);
    expect(await createHooksInstalledFn(() => ({ provider: null, hooks: CLAUDE }), async () => 'installed')('c')).toBe(false);
    expect(await createHooksInstalledFn(() => ({ hooks: CLAUDE }), async () => { throw new Error('x'); })('c')).toBe(false);
  });
});

describe('per login folder, against the real installer', () => {
  let home: string;
  let deps: HookInstallerDeps;
  let work: string;

  /** CLI types: one on the default folder, one pointed at a second account's folder. */
  const cliTypes: Record<string, { provider: 'claude'; env: Record<string, string> }> = {
    main: { provider: 'claude', env: {} },
    second: { provider: 'claude', env: { CLAUDE_CONFIG_DIR: '' } },
  };
  const loginDirOf = (cliTypeId: string, provider: string): string | undefined => {
    const resolved = resolveLoginDir(provider as 'claude', loginEnvFor(provider as 'claude', cliTypes[cliTypeId]?.env ?? {}, {}), home);
    return resolved.isDefault ? undefined : resolved.dir;
  };
  const build = () => createHooksInstalledFn(
    (id) => cliTypes[id] ?? null,
    (hooks, dir) => readHookIntegrationStatus(hooks, deps, undefined, dir),
    loginDirOf,
  );

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'helm-capability-'));
    work = join(home, 'accounts', 'work');
    cliTypes.second.env.CLAUDE_CONFIG_DIR = work;
    deps = {
      homeDir: () => home,
      shimPath: join(home, 'Helm', 'config', 'hooks', 'helm-hook-shim.py'),
      runCommand: async (command) => ({ code: command === 'python' ? 0 : 1 }),
    };
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('does not call a session hooked just because ANOTHER account\'s folder has hooks', async () => {
    const claude = getHookProviderConfig('claude')!;
    await installCliHooks(claude, deps);

    const hooked = build();
    expect(await hooked('main')).toBe(true);
    expect(await hooked('second')).toBe(false);

    await installCliHooks(claude, deps, work);
    expect(await hooked('second')).toBe(true);
  });
});
