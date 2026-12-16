/**
 * A sandbox never creates a project in, or spawns a session in, a directory
 * outside its own dir unless --sandbox-allow-dir names it. Real validation,
 * real PtyManager (fake PTY factory only), real project service and store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PtyManager, type PtyFactory, type PtyProcess } from '../../src/session/pty-manager.js';
import { HelmProjectService } from '../../src/mcp/services/helm-project-service.js';
import { ProjectStore } from '../../src/session/project-store.js';
import { validateProjectDirectory } from '../../src/session/validation.js';
import { activateSandbox, deactivateSandbox } from '../../src/utils/sandbox-state.js';
import { isDirAllowedInSandbox, resolveSandboxContext } from '../../src/utils/sandbox.js';

let root: string;
let sandboxDir: string;
let realRepo: string;

function startSandbox(extraArgs: string[] = []) {
  const context = resolveSandboxContext({
    argv: ['electron', '.', `--sandbox=${sandboxDir}`, ...extraArgs],
    env: {},
    realAppDataBase: join(root, 'real-appdata'),
  })!;
  mkdirSync(context.workspaceDir, { recursive: true });
  activateSandbox(context);
  return context;
}

function fakePty(): PtyProcess {
  return { pid: 1, write: vi.fn(), resize: vi.fn(), kill: vi.fn(), onData: vi.fn(), onExit: vi.fn() };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'helm-sandbox-guard-')));
  sandboxDir = join(root, 'box');
  realRepo = join(root, 'real-repo');
  mkdirSync(realRepo, { recursive: true });
});

afterEach(() => {
  deactivateSandbox();
  rmSync(root, { recursive: true, force: true });
});

describe('sandbox directory guard', () => {
  it('allows the scratch workspace and anything under the sandbox dir', () => {
    const ctx = startSandbox();
    expect(() => validateProjectDirectory(ctx.workspaceDir)).not.toThrow();
    mkdirSync(join(ctx.workspaceDir, 'app', 'src'), { recursive: true });
    expect(() => validateProjectDirectory(join(ctx.workspaceDir, 'app', 'src'))).not.toThrow();
  });

  it('refuses a real repo outside the sandbox dir, naming the escape hatch', () => {
    startSandbox();
    expect(() => validateProjectDirectory(realRepo)).toThrow(/outside the sandbox dir.*--sandbox-allow-dir/s);
  });

  it('--sandbox-allow-dir lets exactly that tree through, and nothing beside it', () => {
    const sibling = join(root, 'real-repo-2');
    mkdirSync(sibling);
    startSandbox([`--sandbox-allow-dir=${realRepo}`]);
    expect(() => validateProjectDirectory(realRepo)).not.toThrow();
    expect(() => validateProjectDirectory(sibling)).toThrow(/outside the sandbox dir/);
  });

  it('is not fooled by .. traversal out of the workspace', () => {
    const ctx = startSandbox();
    expect(() => validateProjectDirectory(join(ctx.workspaceDir, '..', '..', 'real-repo'))).toThrow(/outside the sandbox dir/);
  });

  it('is not fooled by a junction/symlink inside the workspace that points at a real repo', () => {
    const ctx = startSandbox();
    const link = join(ctx.workspaceDir, 'sneaky');
    symlinkSync(realRepo, link, 'junction');
    expect(isDirAllowedInSandbox(ctx, link)).toBe(false);
    expect(() => validateProjectDirectory(link)).toThrow(/outside the sandbox dir/);
  });

  it('is case-insensitive on Windows paths', () => {
    if (process.platform !== 'win32') return;
    const ctx = startSandbox();
    expect(isDirAllowedInSandbox(ctx, ctx.workspaceDir.toUpperCase())).toBe(true);
  });

  it('does nothing outside a sandbox (the real app is unaffected)', () => {
    expect(() => validateProjectDirectory(realRepo)).not.toThrow();
  });
});

describe('guard on the real entry points', () => {
  it('refuses to create a project outside the sandbox dir, and creates the workspace one', () => {
    const ctx = startSandbox();
    const service = new HelmProjectService(new ProjectStore());
    expect(() => service.createProject(realRepo)).toThrow(/outside the sandbox dir/);
    expect(service.createProject(ctx.workspaceDir, 'Scratch').canonicalPath).toBeTruthy();
  });

  it('refuses to spawn a session outside the sandbox dir', () => {
    startSandbox();
    const factory: PtyFactory = { spawn: vi.fn(() => fakePty()) };
    const manager = new PtyManager(factory);
    expect(() => manager.spawn({ sessionId: 's1', command: 'cmd', cwd: realRepo })).toThrow(/Cannot start session.*outside the sandbox dir/s);
    expect(factory.spawn).not.toHaveBeenCalled();
  });

  it('spawns in the sandbox workspace, never the real home dir, when no cwd is given', () => {
    const ctx = startSandbox();
    const factory: PtyFactory = { spawn: vi.fn(() => fakePty()) };
    new PtyManager(factory).spawn({ sessionId: 's2', command: 'cmd' });
    const options = vi.mocked(factory.spawn).mock.calls[0][2] as { cwd: string };
    expect(resolve(options.cwd)).toBe(resolve(ctx.workspaceDir));
  });

  it('spawns a session inside an explicitly allowed real dir', () => {
    startSandbox([`--sandbox-allow-dir=${realRepo}`]);
    const factory: PtyFactory = { spawn: vi.fn(() => fakePty()) };
    new PtyManager(factory).spawn({ sessionId: 's3', command: 'cmd', cwd: realRepo });
    expect(factory.spawn).toHaveBeenCalledTimes(1);
  });
});
