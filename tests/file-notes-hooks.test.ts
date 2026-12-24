/**
 * Notes about a file on the wire: a real profile runtime behind the real hook
 * receiver, with the payloads the CLIs send, in a temp repo with made-up notes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { makeTempRoot } from './helpers/temp-root.js';
import { ConfigLoader } from '../src/config/loader.js';
import { createProfileRuntime } from '../src/electron/profile-runtime-factory.js';
import { ContextInjector } from '../src/session/hooks/context-injector.js';
import { HookReceiver } from '../src/session/hooks/hook-receiver.js';
import type { CreateMemoryInput } from '../src/session/memory-manager.js';
import { MemoryPersistence } from '../src/session/memory-persistence.js';
import type { ProfileRuntime } from '../src/session/profile-runtime.js';
import { PtyManager } from '../src/session/pty-manager.js';

const FILE = 'src/link/reconnect.ts';

describe('notes about a file in hook replies', () => {
  let root: string;
  let repo: string;
  let worktree: string;
  let runtime: ProfileRuntime;
  let receiver: HookReceiver;
  let disabled: string[];

  const start = () => {
    runtime = createProfileRuntime({
      userProfileId: 'A',
      configDir: join(root, 'profile'),
      configLoader: new ConfigLoader({ userProfileId: 'A', profileConfigDir: join(root, 'profile'), globalConfigDir: join(root, 'global') }),
      ptyManager: new PtyManager(),
    });
    const injector = new ContextInjector({
      getSession: (id) => runtime.sessionManager.getSession(id),
      getClaimedPlan: () => null,
      getStartablePlans: () => [],
      getHandover: () => undefined,
      getProjectIdForDirectory: () => null,
      suggest: async () => null,
      getPlanNotes: () => runtime.planNotes,
      getFileNotes: () => runtime.fileNotes,
      getDisabledHookInjections: () => disabled,
    });
    receiver = new HookReceiver({ respond: (event) => injector.respond(event) });
  };
  const put = (path: string, text = 'one\ntwo\n') => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const send = async (session: string, event: string, payload: Record<string, unknown>, cli = 'claude') =>
    (await receiver.receive({ cli, event, payload }, session)).body;
  const hook = async (...args: Parameters<typeof send>) =>
    ((await send(...args)) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? '';
  const read = (session: string, file = join(repo, FILE), extra: Record<string, unknown> = {}) =>
    hook(session, 'PostToolUse', { tool_name: 'Read', tool_input: { file_path: file }, cwd: repo, ...extra });
  const note = (session: string, tldr: string, more: Partial<CreateMemoryInput> = {}) =>
    runtime.memoryManager.createForSession(session, { tldr, content: 'why', files: [FILE], ...more }).id;
  const fact = (session: string, tldr: string, more: Partial<CreateMemoryInput> = {}) =>
    note(session, tldr, { kind: 'fact', evidence: { quote: 'seen', source: 'log' }, ...more });
  const addSession = (id: string, workingDir: string, role?: 'operator') =>
    runtime.sessionManager.addSession({ id, name: id, cliType: 'test', processId: 1, workingDir, ...(role ? { role } : {}) });

  beforeEach(() => {
    root = makeTempRoot('helm-file-notes-');
    repo = join(root, 'repo');
    worktree = join(root, 'trees', 'one');
    for (const dir of ['profile', 'global', 'other']) mkdirSync(join(root, dir));
    writeFileSync(join(root, 'global', 'settings.yaml'), '{}\n');
    writeFileSync(join(root, 'profile', 'cli-types.yaml'), 'test:\n  name: Test\n  displayName: Test\n');
    for (const file of [FILE, 'src/index.ts', 'packages/a/lib/util.ts', 'packages/b/lib/util.ts']) put(join(repo, file));
    execFileSync('git', ['init', '-q', repo], { windowsHide: true });
    execFileSync('git', ['-C', repo, '-c', 'core.autocrlf=false', 'add', '.'], { windowsHide: true });
    // What git writes for a linked worktree.
    const admin = join(repo, '.git', 'worktrees', 'one');
    put(join(admin, 'commondir'), '../..\n');
    put(join(worktree, '.git'), `gitdir: ${admin}\n`);
    put(join(worktree, FILE));
    disabled = [];
    start();
    runtime.projectStore.createProject(repo);
    runtime.projectStore.createProject(join(root, 'other'));
    for (const id of ['a', 'b']) addSession(id, repo);
    addSession('foreign', join(root, 'other'));
    addSession('operator', join(root, 'other'), 'operator');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    runtime.dispose();
    // git may still be listing the files.
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });

  it('answers a read in the documented format with one line, once, also after a restart', async () => {
    const id = fact('a', 'the timer stops');
    note('a', 'maybe the socket', { kind: 'guess' });
    const payload = { tool_name: 'Read', tool_input: { file_path: join(repo, FILE) }, cwd: repo };
    const body = await send('b', 'PostToolUse', payload) as { hookSpecificOutput: { additionalContext: string } };
    // code.claude.com/docs/en/hooks: additionalContext only counts inside hookSpecificOutput, next to the event name.
    expect(body).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: expect.any(String) } });
    const lines = body.hookSpecificOutput.additionalContext.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(new RegExp(`^- ${FILE}: 1 fact, 1 guess\\. fact ${id}: "the timer stops"\\. Also: \\S+$`));
    expect(await send('b', 'PostToolUse', payload)).toEqual({});
    runtime.sessionManager.flushPersist();
    runtime.dispose();
    start();
    runtime.sessionManager.restoreSessions();
    expect(await read('b')).toBe('');
  });

  it('comes again after a compaction, and for a new or corrected note only that note', async () => {
    const first = fact('a', 'the timer stops');
    await read('b');
    await hook('b', 'PreCompact', { trigger: 'auto' });
    expect(await read('b')).toContain('the timer stops');
    fact('a', 'the socket leaks');
    const news = await read('b');
    expect(news).toContain('1 fact. ');
    expect(news).toContain('the socket leaks');
    expect(news).not.toContain('the timer stops');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000);
    runtime.memoryManager.updateForSession('a', first, { tldr: 'the timer is late', evidence: { quote: 'q', source: 's' } });
    expect(await read('b')).toContain('the timer is late');
  });

  it('knows the file in a worktree, and no other file of that name', async () => {
    fact('a', 'the timer stops');
    put(join(repo, 'lib/reconnect.ts'));
    put(join(root, 'elsewhere', FILE));
    expect(await read('b', join(repo, 'lib/reconnect.ts'))).toBe('');
    expect(await read('b', join(root, 'elsewhere', FILE))).toBe('');
    expect(await read('b', join(worktree, FILE))).toContain(`- ${FILE}: 1 fact`);
    expect(await read('b')).toBe('');
  });

  it('says check again when the content differs, not for a new date or other line endings', async () => {
    fact('a', 'the timer stops');
    const file = join(repo, FILE);
    writeFileSync(file, 'one\r\ntwo\r\n');
    utimesSync(file, new Date(), new Date(Date.now() + 60_000));
    expect(await read('b')).not.toContain('check again');
    await hook('b', 'PreCompact', {});
    writeFileSync(file, 'one\nthree\n');
    expect(await read('b')).toMatch(/1 fact; 1 to check again, .*"the timer stops" \(check again\)/);
  });

  it('never shows wrong, private, held back or foreign notes, nor the project\'s notes to others', async () => {
    const wrong = note('a', 'nonsense');
    runtime.memoryManager.setWrong(wrong, 'not so', 'a');
    addSession('loner', join(root, 'global'));
    fact('loner', 'private');
    fact('foreign', 'of the other project');
    const plan = runtime.planManager.create(repo, 'Shared', '').id;
    runtime.planManager.setState(plan, 'coding');
    for (const id of ['a', 'b']) runtime.planManager.claimPlan(plan, id);
    note('a', 'my hunch', { kind: 'guess' });
    expect(await read('b')).not.toContain('- src/');
    fact('a', 'the timer stops');
    await read('b');
    expect(await read('foreign')).toBe('');
    expect(await read('operator')).toBe('');
  });

  it('leaves out what the plan\'s notes told or the session wrote, not what their list cut', async () => {
    const plan = runtime.planManager.create(repo, 'Shared', '').id;
    runtime.planManager.setState(plan, 'coding');
    runtime.planManager.claimPlan(plan, 'a');
    for (let i = 0; i < 9; i++) fact('a', `finding ${i} ${'x'.repeat(110)}`, { files: [`src/f${i}.ts`] });
    runtime.planManager.claimPlan(plan, 'b');
    const list = await hook('b', 'UserPromptSubmit', { prompt: 'go' });
    expect(list).toMatch(/\d more: memory_list/);
    await hook('a', 'UserPromptSubmit', { prompt: 'go' });
    for (let i = 0; i < 9; i++) {
      const line = await read('b', join(repo, `src/f${i}.ts`));
      expect(line.includes(`finding ${i} `)).toBe(!list.includes(`finding ${i} `));
      expect(await read('a', join(repo, `src/f${i}.ts`))).toBe('');
    }
  });

  it('matches an old note by a path in its text that fits exactly one file', async () => {
    note('a', 'old', { files: undefined, content: 'See `link/reconnect.ts:12`, lib/util.ts and index.ts.' });
    await vi.waitFor(async () => expect(await read('b')).toContain('1 unchecked'), { timeout: 5_000 });
    for (const file of ['packages/a/lib/util.ts', 'packages/b/lib/util.ts', 'src/index.ts']) {
      expect(await read('b', join(repo, file))).toBe('');
    }
  });

  it('reads the files of a Codex patch, never a shell command', async () => {
    fact('a', 'the timer stops');
    expect(await hook('b', 'PostToolUse', { tool_name: 'Bash', tool_input: { command: `cat ${FILE}` }, cwd: repo }, 'codex')).toBe('');
    const command = `*** Begin Patch\n*** Update File: ${FILE}\n@@\n-one\n+1\n*** End Patch`;
    expect(await hook('b', 'PostToolUse', { tool_name: 'apply_patch', tool_input: { command }, cwd: repo }, 'codex')).toContain('the timer stops');
  });

  it('keeps a line that found no room for the next hook', async () => {
    const files = Array.from({ length: 6 }, (_, i) => `src/f${i}.ts`);
    files.forEach((file, i) => fact('a', `finding ${i} ${'x'.repeat(100)}`, { files: [file] }));
    const command = files.map((file) => `*** Update File: ${file}`).join('\n');
    const replies = [await hook('b', 'PostToolUse', { tool_name: 'apply_patch', tool_input: { command }, cwd: repo }, 'codex')];
    for (let i = 0; i < 5; i++) replies.push(await hook('b', 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'x' } }, 'codex'));
    expect(replies.every((text) => text.length <= 800)).toBe(true);
    for (let i = 0; i < 6; i++) expect(replies.filter((text) => text.includes(`finding ${i} `))).toHaveLength(1);
  });

  it('is told once when two reads are answered at the same time, not to a subagent, and can be switched off', async () => {
    fact('a', 'the timer stops');
    disabled = ['fileNotes'];
    expect(await read('b')).toBe('');
    disabled = [];
    expect(await read('b', undefined, { agent_id: 'sub-1' })).toBe('');
    expect((await Promise.all([read('b'), read('b')])).filter(Boolean)).toHaveLength(1);
  });

  it('answers normally when the file or the lookup fails', async () => {
    fact('a', 'the timer stops');
    rmSync(join(repo, FILE));
    expect(await read('b')).toContain('the timer stops');
    vi.spyOn(runtime.fileNotes, 'lookUp').mockRejectedValue(new Error('broken'));
    expect(await send('b', 'PostToolUse', { tool_name: 'Read', tool_input: { file_path: 'x' } })).toEqual({});
  });

  it('keeps the hashes and unknown keys in the store, and drops the hashes with the check', () => {
    const id = fact('a', 'the timer stops');
    const path = runtime.paths.memoriesFile;
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    expect(raw.records[0].checkedFiles).toEqual({ at: raw.records[0].verifiedAt, hashes: { [FILE]: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    raw.records[0].fromTheFuture = { x: 1 };
    raw.records[0].checkedFiles = { at: 'broken' };
    writeFileSync(path, JSON.stringify(raw));
    const store = new MemoryPersistence(path);
    const { state, diagnostic } = store.load();
    expect(diagnostic).toBeUndefined();
    store.save(state);
    expect(JSON.parse(readFileSync(path, 'utf8')).records[0]).toMatchObject({ kind: 'fact', fromTheFuture: { x: 1 }, checkedFiles: { at: 'broken' } });
    runtime.memoryManager.updateForSession('a', id, { kind: 'guess' });
    expect(runtime.memoryManager.getRecord(id)).not.toHaveProperty('checkedFiles');
  });
});
