/**
 * Every session starts with TEMP, TMP, TMPDIR and HELM_TMP on its own folder.
 * Real folders, PtyManager, SessionManager and API host; only node-pty and the model are fakes.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerApiSessionHost } from '../src/session/api/api-session-host.js';
import { spawnConfiguredSession, type ConfiguredSessionSpawnParams } from '../src/session/configured-session-spawn.js';
import { SessionManager } from '../src/session/manager.js';
import { ContextInjector } from '../src/session/hooks/context-injector.js';
import type { RoleContextInput } from '../src/session/hooks/role-context.js';
import { ProjectStore } from '../src/session/project-store.js';
import { PtyManager, type PtyFactory, type PtyProcess } from '../src/session/pty-manager.js';
import { ensureSessionTempDir, findSessionTempDir, getSessionTempRoot, sessionTempPath } from '../src/session/session-temp-dir.js';
import { mergeEnv } from '../src/utils/env-merge.js';
import { activateSandbox, deactivateSandbox } from '../src/utils/sandbox-state.js';
import { resolveSandboxContext } from '../src/utils/sandbox.js';

class FakePty implements PtyProcess {
  pid = 1000;
  private exitCallbacks: Array<(e: { exitCode: number }) => void> = [];
  constructor(readonly env: Record<string, string>) {}
  onData(): void {}
  onExit(callback: (e: { exitCode: number }) => void): void { this.exitCallbacks.push(callback); }
  write(): void {}
  resize(): void {}
  kill(): void { this.exit(0); }
  exit(exitCode: number): void { for (const cb of this.exitCallbacks) cb({ exitCode }); }
}

const NAMES = ['TEMP', 'TMP', 'TMPDIR', 'HELM_TMP'];
const CLI = { name: 'Claude', spawnCommand: 'claude {cliSessionName}', resumeCommand: 'claude --resume={cliThreadId}' };
const APP_DATA_VARS = ['APPDATA', 'XDG_CONFIG_HOME', 'HOME'] as const;

let appData: string;
let savedEnv: Array<string | undefined>;
let ptys: FakePty[];
let ptyManager: PtyManager;
let sessionManager: SessionManager;

beforeEach(() => {
  savedEnv = APP_DATA_VARS.map(name => process.env[name]);
  appData = realpathSync(mkdtempSync(join(tmpdir(), 'helm-stmp-')));
  for (const name of APP_DATA_VARS) process.env[name] = appData;
  ptys = [];
  const factory: PtyFactory = {
    spawn: (_file, _args, options) => { const pty = new FakePty(options.env ?? {}); ptys.push(pty); return pty; },
  };
  ptyManager = new PtyManager(factory);
  const projectStore = new ProjectStore();
  projectStore.resolveForPath(process.cwd());
  sessionManager = new SessionManager({ userProfileId: '1', sessionsFile: join(appData, 'sessions.yaml'), projectStore });
});

afterEach(() => {
  deactivateSandbox();
  registerApiSessionHost(null);
  APP_DATA_VARS.forEach((name, i) => {
    if (savedEnv[i] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[i];
  });
  rmSync(appData, { recursive: true, force: true });
});

function spawn(sessionId: string, params: Partial<ConfiguredSessionSpawnParams> = {}, config: object = CLI) {
  return spawnConfiguredSession({
    ptyManager,
    sessionManager,
    configLoader: { resolveCliType: () => ({ id: 'claude', config }), getCliTypeEntry: () => undefined } as never,
    sessionId,
    cliType: 'claude',
    ...params,
  });
}

/** The one folder all four variables name, whatever the letter case of any stray duplicate. */
function tempDirOf(pty: FakePty): string {
  const values = Object.entries(pty.env).filter(([name]) => NAMES.includes(name.toUpperCase()));
  expect(values.map(([name]) => name).sort()).toEqual([...NAMES].sort());
  expect(new Set(values.map(([, value]) => value)).size).toBe(1);
  return values[0][1];
}

describe('spawned sessions', () => {
  it.each([
    ['CLI', {}],
    ['shell', { cliType: 'shell', command: '' }],
  ])('gives a %s session its own existing folder', (_kind, params) => {
    spawn('one', params);
    spawn('two', params);
    const [one, two] = ptys.map(tempDirOf);
    expect(one).toBe(join(getSessionTempRoot(), 'one'));
    expect(two).not.toBe(one);
    expect(existsSync(one) && existsSync(two)).toBe(true);
  });

  it('keeps the folder and its files across a resume, a fresh retry of that resume, and a restore after close', () => {
    spawn('one');
    const dir = tempDirOf(ptys[0]);
    writeFileSync(join(dir, 'notes.txt'), 'keep me');
    ptyManager.kill('one');
    const name = sessionManager.getSession('one')!.cliSessionName!;

    spawn('one', { resumeSessionName: name, resumeThreadId: 'thread' });
    ptys[1].exit(1); // fails fast: Helm retries fresh
    ptyManager.kill('one');
    sessionManager.removeSession('one', { force: true });
    spawn('one', { resumeSessionName: name, resumeThreadId: 'thread' });

    expect(ptys.map(tempDirOf)).toEqual([dir, dir, dir, dir]);
    expect(readFileSync(join(dir, 'notes.txt'), 'utf8')).toBe('keep me');
  });

  it.each([
    ['a file is in the way', () => {
      mkdirSync(dirname(getSessionTempRoot()), { recursive: true });
      writeFileSync(getSessionTempRoot(), 'in the way');
    }],
    ['the app-data path is relative', () => { for (const name of APP_DATA_VARS) process.env[name] = 'relative-app-data'; }],
  ])('starts with the normal environment when %s', (_what, breakRoot) => {
    breakRoot();
    const normal = mergeEnv([process.env]);
    spawn('cli');
    spawn('shell', { cliType: 'shell', command: '' });
    for (const pty of ptys) expect(NAMES.map(name => pty.env[name])).toEqual(NAMES.map(name => normal[name]));
    expect(sessionManager.hasSession('cli') && sessionManager.hasSession('shell')).toBe(true);
  });

  it('beats a temp folder the CLI type sets, and leaves its other variables alone', () => {
    const own = process.platform === 'win32' ? 'Temp' : 'TEMP';
    spawn('one', {}, { ...CLI, env: [{ name: own, value: 'C:\\elsewhere' }, { name: 'KEEP', value: 'yes' }] });
    expect(tempDirOf(ptys[0])).toBe(sessionTempPath('one'));
    expect(ptys[0].env.KEEP).toBe('yes');
  });
});

describe('the note at session start', () => {
  /** What the CLI is told, with instructions that fill the whole ordinary allowance. */
  async function told(source: string, roleId?: string): Promise<string> {
    const injector = new ContextInjector({
      getSession: id => sessionManager.getSession(id),
      getClaimedPlan: () => null,
      getStartablePlans: () => [],
      getHandover: () => undefined,
      suggest: async () => null,
      getProjectIdForDirectory: () => null,
      getHookInjectionOverrides: () => ({ sessionInstructions: 'x'.repeat(2500), sessionInstructionsFactory: 'y'.repeat(2500) }),
      getRoleContext: session => (roleId
        ? { role: { id: roleId, name: roleId, brief: 'Do the plan.', skills: [] }, factory: { name: 'F', targetBranch: 'main' }, session } as unknown as RoleContextInput
        : null),
      getSessionTempDir: findSessionTempDir,
    });
    const reply = await injector.respond({ cli: 'claude', event: 'SessionStart', source, helmSessionId: 'one', receivedAt: 1, raw: {} });
    return (reply!.body.hookSpecificOutput as { additionalContext: string }).additionalContext;
  }

  it("names the session's own folder at start and again after a clear or compaction, only while it is there", async () => {
    spawn('one');
    spawn('two');
    const dir = tempDirOf(ptys[0]);
    for (const source of ['startup', 'resume', 'clear', 'compact']) expect(await told(source)).toContain(`[HELM_TMP] Put scratch files in this session's own temp folder: "${dir}"`);

    rmSync(dir, { recursive: true });
    expect(await told('compact')).not.toContain('HELM_TMP');
    symlinkSync(sessionTempPath('two')!, dir, 'junction');
    expect(await told('compact')).not.toContain('HELM_TMP');
  });

  it.each(['worker', 'reviewer'])('reaches a factory %s beside its role', async (roleId) => {
    spawn('one');
    const context = await told('startup', roleId);
    expect(context).toContain('y'.repeat(2500));
    expect(context).toContain(`[HELM_ROLE] You are the ${roleId}`);
    expect(context).toContain(tempDirOf(ptys[0]));
  });

  it('is left out when the folder could not be created', async () => {
    mkdirSync(dirname(getSessionTempRoot()), { recursive: true });
    writeFileSync(getSessionTempRoot(), 'in the way');
    spawn('one');
    expect(await told('startup')).not.toContain('HELM_TMP');
  });
});

describe('session temp root', () => {
  it.each(['', '.', '..', '../x', '..\\x', 'a/b', 'C:\\x', 'C:x', '/x', 'a.b', 'x ', 'NUL', 'com1', 'a'.repeat(101)])(
    'refuses the id %j and creates nothing', (id) => {
      expect(sessionTempPath(id)).toBeNull();
      expect(ensureSessionTempDir(id)).toBeNull();
      expect(readdirSync(appData)).toEqual([]);
    });

  it('refuses a link in place of the folder and leaves its target alone', () => {
    const outside = join(appData, 'outside');
    mkdirSync(outside);
    mkdirSync(getSessionTempRoot(), { recursive: true });
    symlinkSync(outside, sessionTempPath('one')!, 'junction');
    expect(ensureSessionTempDir('one')).toBeNull();
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a link in place of the root, and the session starts with the normal environment', () => {
    const outside = join(appData, 'outside');
    mkdirSync(outside);
    mkdirSync(dirname(getSessionTempRoot()), { recursive: true });
    symlinkSync(outside, getSessionTempRoot(), 'junction');
    const normal = mergeEnv([process.env]);
    expect(ensureSessionTempDir('one')).toBeNull();
    spawn('one');
    expect(NAMES.map(name => ptys[0].env[name])).toEqual(NAMES.map(name => normal[name]));
    expect(readdirSync(outside)).toEqual([]);
  });

  it('stays inside an active sandbox', () => {
    const dir = join(appData, 'sandbox');
    activateSandbox(resolveSandboxContext({ argv: ['helm', `--sandbox=${dir}`], env: process.env, realAppDataBase: join(appData, 'real') })!);
    const made = ensureSessionTempDir('one')!;
    expect(made.startsWith(dir)).toBe(true);
    expect(basename(made)).toBe('one');
    expect(existsSync(made)).toBe(true);
  });
});

describe('mergeEnv', () => {
  it("on Windows gives one PATH, the session's, and changes nothing else", () => {
    expect(mergeEnv([{ Path: 'base', SystemRoot: 'C:\\Windows', Other: '1' }, { PATH: 'session' }], 'win32'))
      .toEqual({ PATH: 'session', SystemRoot: 'C:\\Windows', Other: '1' });
    expect(mergeEnv([{ Path: 'base' }, undefined], 'win32')).toEqual({ Path: 'base' });
  });
});
