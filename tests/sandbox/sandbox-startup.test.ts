/**
 * The whole first-run flow with real modules and temp dirs: seed from a fake
 * "real install", enforce isolation, create the scratch project, publish the
 * runtime file — and leave the real install untouched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import * as YAML from 'yaml';

vi.mock('../../src/utils/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  ensureSandboxWorkspaceProject,
  finalizeSandboxStartup,
  runSandboxStartupStep,
  seedSandboxIfRequested,
} from '../../src/electron/sandbox-startup.js';
import { loadProjectRecords } from '../../src/session/project-persistence.js';
import { getProfilePersistencePaths } from '../../src/session/persistence-paths.js';
import {
  SANDBOX_RUNTIME_FILE,
  describeSandbox,
  removeSandboxRuntimeInfo,
  resolveSandboxContext,
} from '../../src/utils/sandbox.js';
import { getConfigDir, getProfileConfigDir, getUserDataDir } from '../../src/utils/app-paths.js';
import { activateSandbox, deactivateSandbox } from '../../src/utils/sandbox-state.js';

const REAL_PORT = 47421;
const REAL_TOKEN = 'REAL-SHARED-BEARER-TOKEN-0123456789abcdef0123456789';

let root: string;
let realBase: string;

function write(file: string, content: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      out[relative(dir, full)] = `${createHash('sha1').update(readFileSync(full)).digest('hex')}@${statSync(full).mtimeMs}`;
    }
  };
  walk(dir);
  return out;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'helm-sandbox-startup-'));
  realBase = join(root, 'real');
  const helm = join(realBase, 'Helm');
  write(join(helm, 'config', 'settings.yaml'), YAML.stringify({
    notifications: true, editorPrefs: { theme: 'x' },
    mcp: { enabled: true, port: REAL_PORT, authToken: REAL_TOKEN },
    mobileLan: { enabled: true, port: 47475 },
  }));
  write(join(helm, 'profiles', '1', 'config', 'cli-types.yaml'), 'tools: {}\n');
  write(join(helm, 'profiles', '1', 'config', 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'real', name: 'real-repo', canonicalPath: 'X:/real-repo' }] }));
  write(join(helm, 'profiles', '1', 'config', 'sessions.yaml'), 'sessions: [real]\n');
});

afterEach(() => {
  deactivateSandbox();
  rmSync(root, { recursive: true, force: true });
});

describe('first run of a seeded sandbox', () => {
  it('seeds, isolates, creates one scratch project, publishes its endpoint, and leaves the real install untouched', async () => {
    const before = snapshot(realBase);
    const context = resolveSandboxContext({
      argv: ['electron', '.', `--sandbox=${join(root, 'box')}`, '--sandbox-name=ux', '--sandbox-seed'],
      env: {},
      realAppDataBase: realBase,
    })!;
    mkdirSync(context.workspaceDir, { recursive: true });
    activateSandbox(context);

    const globalConfigDir = getConfigDir('');
    const profileConfigDir = getProfileConfigDir('1');
    seedSandboxIfRequested(context);
    const result = await finalizeSandboxStartup(context, {
      globalConfigDir, profileConfigDir, userData: getUserDataDir(), appVersion: '0.0.0',
    });

    // Own endpoint: not the real port, not the real token.
    expect(result.port).not.toBe(REAL_PORT);
    expect(result.token).not.toBe(REAL_TOKEN);
    const settings = YAML.parse(readFileSync(join(globalConfigDir, 'settings.yaml'), 'utf8'));
    expect(settings).toMatchObject({
      notifications: true,
      editorPrefs: { theme: 'x' }, // seeded
      mcp: { enabled: true, port: result.port, authToken: result.token },
      mobileLan: { enabled: false },
      updateCheck: 'manual',
    });
    expect(readFileSync(join(globalConfigDir, 'settings.yaml'), 'utf8')).not.toContain(REAL_TOKEN);

    // Seeded tool settings arrived; real project data did not.
    expect(existsSync(join(profileConfigDir, 'cli-types.yaml'))).toBe(true);
    expect(existsSync(join(profileConfigDir, 'sessions.yaml'))).toBe(false);
    const projects = loadProjectRecords(getProfilePersistencePaths(profileConfigDir).projectsFile);
    expect(projects).toHaveLength(1);
    expect(projects[0].name).toBe('Sandbox workspace');
    expect(projects[0].canonicalPath.toLowerCase()).toContain('workspace');
    expect(JSON.stringify(projects)).not.toContain('real-repo');

    // Where an agent finds it.
    const info = JSON.parse(readFileSync(join(context.dir, SANDBOX_RUNTIME_FILE), 'utf8'));
    expect(info).toMatchObject({ name: 'ux', pid: process.pid, mcpPort: result.port, mcpToken: result.token, mcpUrl: `http://127.0.0.1:${result.port}/mcp` });

    // The real install: byte- and mtime-identical.
    expect(snapshot(realBase)).toEqual(before);
  });

  it('is idempotent: a second start keeps the same token, port and a single project', async () => {
    const context = resolveSandboxContext({ argv: ['electron', '.', `--sandbox=${join(root, 'box')}`], env: {}, realAppDataBase: realBase })!;
    activateSandbox(context);
    const paths = { globalConfigDir: getConfigDir(''), profileConfigDir: getProfileConfigDir('1'), userData: getUserDataDir(), appVersion: '0' };
    const first = await finalizeSandboxStartup(context, paths);
    const second = await finalizeSandboxStartup(context, paths);
    expect(second).toEqual(first);
    expect(loadProjectRecords(getProfilePersistencePaths(paths.profileConfigDir).projectsFile)).toHaveLength(1);
  });

  it('without --sandbox-seed nothing is copied from the real install', async () => {
    const context = resolveSandboxContext({ argv: ['electron', '.', `--sandbox=${join(root, 'box')}`], env: {}, realAppDataBase: realBase })!;
    activateSandbox(context);
    seedSandboxIfRequested(context);
    expect(existsSync(join(getProfileConfigDir('1'), 'cli-types.yaml'))).toBe(false);
  });
});

describe('runtime info and public description', () => {
  it('only the owning pid removes the runtime file', async () => {
    const context = resolveSandboxContext({ argv: ['electron', '.', `--sandbox=${join(root, 'box')}`], env: {}, realAppDataBase: realBase })!;
    activateSandbox(context);
    await finalizeSandboxStartup(context, { globalConfigDir: getConfigDir(''), profileConfigDir: getProfileConfigDir('1'), userData: getUserDataDir(), appVersion: '0' });
    const file = join(context.dir, SANDBOX_RUNTIME_FILE);
    removeSandboxRuntimeInfo(context, process.pid + 1); // a stale/other process
    expect(existsSync(file)).toBe(true);
    removeSandboxRuntimeInfo(context, process.pid);
    expect(existsSync(file)).toBe(false);
  });

  it('the renderer-facing description carries no token and no real data dir', () => {
    const context = resolveSandboxContext({ argv: ['electron', '.', `--sandbox=${join(root, 'box')}`], env: {}, realAppDataBase: realBase })!;
    const described = JSON.stringify(describeSandbox(context));
    expect(described).not.toContain(realBase);
    expect(described).not.toMatch(/token/i);
    expect(describeSandbox(null)).toEqual({ active: false, name: '', dir: '', disabledServices: [] });
    expect(describeSandbox(context).disabledServices).toEqual(expect.arrayContaining(['mobile-lan', 'scheduler', 'updater']));
  });

  it('registering the workspace twice does not duplicate the project', () => {
    const context = resolveSandboxContext({ argv: ['electron', '.', `--sandbox=${join(root, 'box')}`], env: {}, realAppDataBase: realBase })!;
    const profileDir = join(root, 'p');
    ensureSandboxWorkspaceProject(context, profileDir);
    ensureSandboxWorkspaceProject(context, profileDir);
    expect(loadProjectRecords(getProfilePersistencePaths(profileDir).projectsFile)).toHaveLength(1);
  });
});

describe('a failing startup step', () => {
  it('is reported once and stops startup instead of escaping as an unhandled rejection', async () => {
    const failures: Array<{ label: string; message: string }> = [];
    const onFailure = (label: string, error: unknown) => failures.push({ label, message: String(error) });

    expect(await runSandboxStartupStep('seed', () => { throw new Error('disk full'); }, onFailure)).toBe(false);
    expect(await runSandboxStartupStep('finalize', async () => { throw new Error('no free port'); }, onFailure)).toBe(false);
    expect(failures).toEqual([
      { label: 'seed', message: 'Error: disk full' },
      { label: 'finalize', message: 'Error: no free port' },
    ]);
  });

  it('lets a healthy step through without calling the failure handler', async () => {
    let called = false;
    expect(await runSandboxStartupStep('seed', async () => 'fine', () => { called = true; })).toBe(true);
    expect(called).toBe(false);
  });

  it('a real seed that throws (the source is a file where a directory should be) is caught, not thrown', async () => {
    const context = resolveSandboxContext({
      argv: ['electron', '.', `--sandbox=${join(root, 'box')}`, '--sandbox-seed'], env: {}, realAppDataBase: realBase,
    })!;
    activateSandbox(context);
    // Make the seed's own marker write impossible: the sandbox dir path is occupied by a plain file.
    mkdirSync(join(root), { recursive: true });
    writeFileSync(join(root, 'box'), 'i am a file, not a directory');
    const failures: string[] = [];
    const ok = await runSandboxStartupStep('seed', () => seedSandboxIfRequested(context), label => failures.push(label));
    expect(ok).toBe(false);
    expect(failures).toEqual(['seed']);
  });
});
