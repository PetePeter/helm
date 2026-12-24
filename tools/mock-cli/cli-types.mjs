// The CLI types of a sandbox started with --mock-clis: only mocks and a plain shell, so no real CLI can be started
// there by accident. Written before Helm starts; Helm keeps an existing cli-types.yaml.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import {
  MOCK_SANDBOX_MARKER, assertNoLinksInMockSandbox, assertOutsideRealCliFolders, assertSafeSandboxDir, mockHomeDir, realHomeDir,
  sandboxCliTypesFile,
} from '../../src/utils/sandbox-path-guard.mjs';

export const MOCK_CLI_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'mock-cli.mjs');
const CMD_ID = '7f4b0a25-8e36-4c19-a2f7-4b1d6c9e2a44'; // the shipped plain shell

const MOCKS = [
  { id: 'c1a0de00-0000-4000-8000-000000000001', name: 'Mock Claude', as: 'claude', folder: 'claude', hooks: true },
  { id: 'c1a0de00-0000-4000-8000-000000000002', name: 'Mock Claude (no hooks)', as: 'claude', folder: 'claude-no-hooks', hooks: false },
  { id: 'c1a0de00-0000-4000-8000-000000000003', name: 'Mock Claude (unknown question)', as: 'claude', folder: 'claude-unknown', hooks: true, trustScreen: 'unknown-startup' },
  { id: 'c1a0de00-0000-4000-8000-000000000004', name: 'Mock Claude (no provider)', as: 'claude', folder: 'claude-no-provider', hooks: false, provider: null },
  { id: 'c0de0000-0000-4000-8000-000000000001', name: 'Mock Codex', as: 'codex', folder: 'codex', hooks: true },
  { id: 'c0de0000-0000-4000-8000-000000000002', name: 'Mock Codex (no hooks)', as: 'codex', folder: 'codex-no-hooks', hooks: false },
  { id: 'c0de0000-0000-4000-8000-000000000003', name: 'Mock Codex (unknown question)', as: 'codex', folder: 'codex-unknown', hooks: true, trustScreen: 'unknown-startup' },
  { id: 'c0b11070-0000-4000-8000-000000000001', name: 'Mock Copilot', as: 'copilot', folder: 'copilot', hooks: false },
];

const mockHome = (sandboxDir, mock) => join(sandboxDir, 'mock-cli', mock.folder);

export function mockCliTypes(sandboxDir, script = MOCK_CLI_SCRIPT) {
  const types = {};
  for (const mock of MOCKS) {
    const home = mockHome(sandboxDir, mock);
    const base = [`node "${script}" --as=${mock.as}`, mock.trustScreen ? `--trust-screen=${mock.trustScreen}` : '', mock.hooks ? '' : '--no-hooks']
      .filter(Boolean).join(' ');
    types[mock.id] = {
      id: mock.id,
      name: mock.name,
      displayName: mock.name,
      provider: mock.provider === undefined ? mock.as : mock.provider,
      spawnCommand: mock.as === 'codex' ? base : `${base} --session-id {cliSessionName}`,
      resumeCommand: mock.as === 'codex' ? `${base} resume {cliThreadId}` : `${base} --resume={cliThreadId}`,
      ...(mock.as === 'codex' ? { renameCommand: '/rename helm-{cliSessionName}' } : {}),
      initialPrompt: [],
      initialPromptDelay: 2000,
      pasteMode: 'pty',
      submitSuffix: '\\r',
      largeTextAsTempFile: true,
      helmActions: { clear: mock.as === 'codex' ? '/new{Enter}' : '/clear{Enter}', compact: '/compact{Enter}', export: '' },
      // No startupPrompts: Helm then uses the rules it ships, which is what a test wants to see.
      // Both folder variables, always: Helm itself writes Codex folder trust to CODEX_HOME, or to the real
      // ~/.codex when it is unset, and it reads hook status from these folders.
      env: [
        { name: 'MOCK_CLI_HOME', value: home },
        { name: 'CLAUDE_CONFIG_DIR', value: home },
        { name: 'CODEX_HOME', value: home },
      ],
    };
  }
  types[CMD_ID] = {
    id: CMD_ID, name: 'cmd', displayName: 'cmd', spawnCommand: 'cmd.exe', initialPrompt: [], initialPromptDelay: 2000,
    pasteMode: 'pty', submitSuffix: '\\r', helmPreambleForInterSession: false, provider: null,
  };
  return types;
}

/**
 * The hook file Helm looks for in a login folder. One entry naming Helm's hook program is enough for Helm to treat
 * the CLI as hooked. Nothing runs it: the mock posts its hooks itself.
 */
function hookFile(mock, realAppData) {
  const program = join(realAppData, 'Helm', 'config', 'hooks', 'helm-hook');
  const group = { matcher: '*', hooks: [{ type: 'command', command: `${program} ${mock.as} SessionStart`, timeout: 10 }] };
  return { name: mock.as === 'codex' ? 'hooks.json' : 'settings.json', content: { hooks: { SessionStart: [group] } } };
}

/**
 * Make `sandboxDir` a mock-only sandbox. Throws, before reading or writing anything in it, when the place is a real
 * CLI or Helm folder or a link leads out of it; and before writing, when it already has other CLI types.
 */
export function installMockClis(sandboxDir, realAppData, { script = MOCK_CLI_SCRIPT, userHome = realHomeDir() } = {}) {
  assertSafeSandboxDir(sandboxDir, realAppData);
  assertOutsideRealCliFolders(sandboxDir, userHome);
  assertNoLinksInMockSandbox(sandboxDir);
  const file = sandboxCliTypesFile(sandboxDir);
  const types = mockCliTypes(sandboxDir, script);
  if (existsSync(file)) {
    const others = Object.keys(parse(readFileSync(file, 'utf8')) ?? {}).filter(id => !Object.hasOwn(types, id));
    if (others.length > 0) throw new Error(`--mock-clis needs a new sandbox: ${sandboxDir} already has other CLI types (use another --name or --dir)`);
  }
  mkdirSync(mockHomeDir(sandboxDir), { recursive: true });
  // The marker first: a sandbox left half made is then refused at its next start instead of using the real CLIs.
  writeFileSync(join(sandboxDir, MOCK_SANDBOX_MARKER), JSON.stringify({ note: 'Made with --mock-clis; see docs/sandbox-mode.md' }));
  for (const mock of MOCKS) {
    const home = mockHome(sandboxDir, mock);
    mkdirSync(home, { recursive: true });
    if (!mock.hooks) continue;
    const { name, content } = hookFile(mock, realAppData);
    writeFileSync(join(home, name), JSON.stringify(content, null, 2));
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(types, null, 2)); // JSON is YAML
  return file;
}
