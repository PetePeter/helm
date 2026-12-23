import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createProfileRuntime } from '../src/electron/profile-runtime-factory.js';
import { ProfileRuntimeRegistry } from '../src/session/profile-runtime-registry.js';
import { getProfilePersistencePaths } from '../src/session/persistence-paths.js';
import { loadSessions, saveSessions } from '../src/session/session-persistence.js';
import { ConfigLoader } from '../src/config/loader.js';
import { PtyManager } from '../src/session/pty-manager.js';
import { etaWhereOf } from '../src/session/eta-tracker.js';
import { BUILTIN_SHELL_CLI_TYPE } from '../src/types/session.js';

const tempDirs: string[] = [];
const runtimes: Array<{ dispose(): void }> = [];

function profileDir(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `helm-profile-${name}-`));
  tempDirs.push(root);
  return root;
}

function configLoader(profileId: string, configDir: string, globalConfigDir: string): ConfigLoader {
  mkdirSync(configDir, { recursive: true });
  mkdirSync(globalConfigDir, { recursive: true });
  writeFileSync(join(globalConfigDir, 'settings.yaml'), '{}\n');
  writeFileSync(join(configDir, 'cli-types.yaml'), 'test:\n  name: Test\n  displayName: Test\n');
  return new ConfigLoader({ userProfileId: profileId, profileConfigDir: configDir, globalConfigDir });
}

function snapshotTree(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const visit = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      const file = join(dir, entry);
      if (statSync(file).isDirectory()) visit(file);
      else files.set(file.slice(root.length), readFileSync(file, 'base64'));
    }
  };
  visit(root);
  return files;
}

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.dispose();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('ProfileRuntime', () => {
  it('keeps every completed member current and queues persisted notices for non-completers', () => {
    const config = profileDir('plan-members');
    const globalConfig = profileDir('plan-members-global');
    const loader = configLoader('A', config, globalConfig);
    const runtime = createProfileRuntime({
      userProfileId: 'A', configDir: config, configLoader: loader, ptyManager: new PtyManager(),
    });
    runtimes.push(runtime);
    for (const id of ['lead-session', 'member-session']) {
      runtime.sessionManager.addSession({ id, name: id, cliType: 'test', processId: 10, workingDir: 'X:\\repo' });
    }
    const plan = runtime.planManager.create('X:\\repo', 'Shared task', '');
    runtime.planManager.setState(plan.id, 'coding');
    runtime.planManager.claimPlan(plan.id, 'lead-session');
    runtime.planManager.claimPlan(plan.id, 'member-session');
    runtime.sessionManager.updateSession('lead-session', { currentPlanId: plan.id });
    runtime.sessionManager.updateSession('member-session', { currentPlanId: plan.id });

    const completed = runtime.planManager.completeItem(plan.id, 'Both sessions finished the task', 'lead-session');

    expect(completed?.sessionClaims).toBeUndefined();
    expect(runtime.sessionManager.getSession('lead-session')).toMatchObject({ currentPlanId: plan.id });
    expect(runtime.sessionManager.getSession('member-session')).toMatchObject({
      currentPlanId: plan.id,
      pendingPlanCompletionIds: [plan.id],
    });
    runtime.planManager.archivePlan(plan.id);
    expect(runtime.sessionManager.getSession('lead-session')?.currentPlanId).toBe(plan.id);
    expect(runtime.sessionManager.getSession('member-session')?.currentPlanId).toBe(plan.id);
  });

  it('releases claims on a real close and keeps them on restore rollback', () => {
    const config = profileDir('claim-close');
    const globalConfig = profileDir('claim-close-global');
    const loader = configLoader('A', config, globalConfig);
    const runtime = createProfileRuntime({
      userProfileId: 'A', configDir: config, configLoader: loader, ptyManager: new PtyManager(),
    });
    runtimes.push(runtime);
    for (const id of ['leaving', 'remaining', 'rollback']) {
      runtime.sessionManager.addSession({ id, name: id, cliType: 'test', processId: 10, workingDir: 'X:\\repo' });
    }
    const item = runtime.planManager.create('X:\\repo', 'Open task', '');
    runtime.planManager.setState(item.id, 'coding');
    runtime.planManager.claimPlan(item.id, 'leaving');
    runtime.planManager.claimPlan(item.id, 'remaining');
    runtime.planManager.claimPlan(item.id, 'rollback');
    runtime.sessionManager.updateSession('remaining', { currentPlanId: item.id });
    runtime.sessionManager.updateSession('rollback', { currentPlanId: item.id });

    runtime.sessionManager.removeSession('leaving');
    expect(item.sessionId).toBe('remaining');
    expect(item.sessionClaims?.map(claim => claim.sessionId)).toEqual(['remaining', 'rollback']);

    runtime.sessionManager.removeSession('rollback', { reason: 'restore-rollback' });
    expect(item.sessionClaims?.map(claim => claim.sessionId)).toEqual(['remaining', 'rollback']);

    runtime.planManager.archivePlan(item.id);
    expect(item.sessionClaims).toBeUndefined();
    expect(runtime.sessionManager.getSession('remaining')?.currentPlanId).toBeUndefined();
  });

  it('prunes dead claims after a readable session restore and preserves them when the list cannot be read', () => {
    const config = profileDir('startup-claim-prune');
    const globalConfig = profileDir('startup-claim-prune-global');
    const loader = configLoader('A', config, globalConfig);
    const runtime = createProfileRuntime({
      userProfileId: 'A', configDir: config, configLoader: loader, ptyManager: new PtyManager(),
    });
    runtimes.push(runtime);

    const plan = runtime.planManager.create('X:\\repo', 'Restored shared work', '');
    runtime.planManager.setState(plan.id, 'coding');
    runtime.planManager.claimPlan(plan.id, 'missing-session');
    runtime.planManager.claimPlan(plan.id, 'live-session');
    const updatedAt = plan.updatedAt;
    saveSessions([{
      id: 'live-session', name: 'Live', userProfileId: 'A', cliType: 'test', processId: 10, workingDir: 'X:\\repo',
    }], getProfilePersistencePaths(config).sessionsFile);

    runtime.sessionManager.restoreSessions();

    expect(plan.sessionId).toBe('live-session');
    expect(plan.sessionClaims?.map(claim => claim.sessionId)).toEqual(['live-session']);
    expect(plan.updatedAt).toBe(updatedAt);

    const unreadable = runtime.planManager.create('X:\\repo', 'Keep claims on read failure', '');
    runtime.planManager.setState(unreadable.id, 'coding');
    runtime.planManager.claimPlan(unreadable.id, 'session-to-preserve');
    writeFileSync(getProfilePersistencePaths(config).sessionsFile, 'sessions: [\n');

    runtime.sessionManager.restoreSessions();

    expect(unreadable.sessionId).toBe('session-to-preserve');
    expect(unreadable.sessionClaims?.map(claim => claim.sessionId)).toEqual(['session-to-preserve']);
  });

  it('does not prune from a partial session list, but ignores valid intentionally filtered rows', () => {
    const config = profileDir('partial-session-restore');
    const globalConfig = profileDir('partial-session-restore-global');
    const loader = configLoader('A', config, globalConfig);
    const runtime = createProfileRuntime({
      userProfileId: 'A', configDir: config, configLoader: loader, ptyManager: new PtyManager(),
    });
    runtimes.push(runtime);
    const sessionFile = getProfilePersistencePaths(config).sessionsFile;

    const plan = runtime.planManager.create('X:\\repo', 'Partial restore claim', '');
    runtime.planManager.setState(plan.id, 'coding');
    runtime.planManager.claimPlan(plan.id, 'missing-session');
    runtime.planManager.claimPlan(plan.id, 'live-session');
    writeFileSync(sessionFile, [
      'sessions:',
      '  - id: live-session',
      '    name: Live',
      '    userProfileId: A',
      '    cliType: test',
      '    processId: 10',
      '    workingDir: X:\\repo',
      '  - malformed: true',
    ].join('\n'));

    runtime.sessionManager.restoreSessions();

    expect(plan.sessionClaims?.map(claim => claim.sessionId)).toEqual(['missing-session', 'live-session']);

    writeFileSync(sessionFile, [
      'sessions:',
      '  - id: live-session',
      '    name: Live',
      '    userProfileId: A',
      '    cliType: test',
      '    processId: 10',
      '    workingDir: X:\\repo',
      '  - id: shell-session',
      '    name: Built in shell',
      '    userProfileId: A',
      `    cliType: "${BUILTIN_SHELL_CLI_TYPE}"`,
      '    processId: 0',
      '  - id: foreign-session',
      '    name: Other profile',
      '    userProfileId: B',
      '    cliType: test',
      '    processId: 11',
      '    workingDir: X:\\repo',
    ].join('\n'));

    runtime.sessionManager.restoreSessions();

    expect(plan.sessionClaims?.map(claim => claim.sessionId)).toEqual(['live-session']);
  });

  it('clears every member currentPlanId when an unfinished shared plan is archived', () => {
    const config = profileDir('shared-plan-archive');
    const globalConfig = profileDir('shared-plan-archive-global');
    const loader = configLoader('A', config, globalConfig);
    const runtime = createProfileRuntime({
      userProfileId: 'A', configDir: config, configLoader: loader, ptyManager: new PtyManager(),
    });
    runtimes.push(runtime);
    for (const id of ['member-one', 'member-two']) {
      runtime.sessionManager.addSession({ id, name: id, cliType: 'test', processId: 10, workingDir: 'X:\\repo' });
    }
    const plan = runtime.planManager.create('X:\\repo', 'Shared unfinished task', '');
    runtime.planManager.setState(plan.id, 'coding');
    runtime.planManager.claimPlan(plan.id, 'member-one');
    runtime.planManager.claimPlan(plan.id, 'member-two');
    runtime.sessionManager.updateSession('member-one', { currentPlanId: plan.id });
    runtime.sessionManager.updateSession('member-two', { currentPlanId: plan.id });

    runtime.planManager.archivePlan(plan.id);

    expect(plan.sessionId).toBeUndefined();
    expect(plan.sessionClaims).toBeUndefined();
    expect(runtime.sessionManager.getSession('member-one')?.currentPlanId).toBeUndefined();
    expect(runtime.sessionManager.getSession('member-two')?.currentPlanId).toBeUndefined();
  });

  it('leaves saved scheduled tasks alone when disposed without starting the scheduler', () => {
    const config = profileDir('dispose-unstarted');
    const loader = configLoader('A', config, profileDir('dispose-unstarted-global'));
    const runtime = createProfileRuntime({
      userProfileId: 'A', configDir: config, configLoader: loader, ptyManager: new PtyManager(),
    });
    const file = join(config, 'scheduled-tasks.yaml');
    const content = 'tasks:\n  - { id: a, title: Kept, scheduledTime: "2030-01-01T00:00:00.000Z", status: pending }\n';
    writeFileSync(file, content);

    runtime.dispose();

    expect(readFileSync(file, 'utf8')).toBe(content);
  });

  it('detaches scheduled-task listeners when the runtime is disposed', () => {
    const config = profileDir('listener-dispose');
    const globalConfig = profileDir('listener-global');
    const loader = configLoader('A', config, globalConfig);
    const runtime = createProfileRuntime({
      userProfileId: 'A', configDir: config, configLoader: loader, ptyManager: new PtyManager(),
    });
    const planListeners = runtime.planManager.listenerCount('plan:completed');

    expect(planListeners).toBe(2);

    runtime.dispose();

    expect(runtime.planManager.listenerCount('plan:completed')).toBe(planListeners - 2);
  });

  it('isolates real project and session stores and resolves a session owner', () => {
    const configA = profileDir('a');
    const configB = profileDir('b');
    const globalConfigDir = profileDir('global');
    const loaderA = configLoader('A', configA, globalConfigDir);
    const runtimeA = createProfileRuntime({ userProfileId: 'A', configDir: configA, configLoader: loaderA, ptyManager: new PtyManager() });
    const runtimeB = createProfileRuntime({
      userProfileId: 'B', configDir: configB, configLoader: loaderA.createProfileView('B', configB), ptyManager: new PtyManager(),
    });
    const registry = new ProfileRuntimeRegistry([runtimeA, runtimeB]);

    runtimeA.projectStore.createProject('X:\\coding\\profile-a', 'Profile A');
    runtimeA.sessionManager.addSession({
      id: 'session-a', name: 'A', cliType: 'test', processId: 10, workingDir: 'X:\\coding\\profile-a',
    });

    expect(runtimeB.projectStore.list()).toEqual([]);
    expect(runtimeB.sessionManager.getAllSessions()).toEqual([]);
    expect(registry.findSessionOwner('session-a')).toBe(runtimeA);
    expect(registry.findSessionOwner('missing')).toBeUndefined();

    const sessionFile = getProfilePersistencePaths(configA).sessionsFile;
    expect(readFileSync(sessionFile, 'utf8')).toContain('userProfileId: A');
    expect(loadSessions(sessionFile, 'A')[0]?.userProfileId).toBe('A');
  });

  it('keeps every persisted manager isolated behind its profile paths', () => {
    const configA = profileDir('full-a');
    const configB = profileDir('full-b');
    const globalConfigDir = profileDir('full-global');
    const loaderA = configLoader('A', configA, globalConfigDir);
    const ptyManager = new PtyManager();
    const runtimeA = createProfileRuntime({ userProfileId: 'A', configDir: configA, configLoader: loaderA, ptyManager });
    const runtimeB = createProfileRuntime({
      userProfileId: 'B', configDir: configB, configLoader: loaderA.createProfileView('B', configB), ptyManager,
    });
    runtimes.push(runtimeA, runtimeB);

    const projectB = runtimeB.projectStore.createProject('X:\\coding\\profile-b', 'Profile B');
    runtimeB.projectStore.save();
    runtimeB.sessionManager.addSession({
      id: 'session-b', name: 'B', cliType: 'test', processId: 20, workingDir: projectB.canonicalPath,
    });
    const planB = runtimeB.planManager.create(projectB.canonicalPath, 'B plan', '');
    runtimeB.skillManager.list();
    const bBefore = snapshotTree(configB);

    const projectA = runtimeA.projectStore.createProject('X:\\coding\\profile-a-full', 'Profile A');
    runtimeA.projectStore.save();
    const sessionA = {
      id: 'session-a-full', name: 'A', cliType: 'test', processId: 10, workingDir: projectA.canonicalPath,
    };
    runtimeA.sessionManager.addSession(sessionA);
    const planA = runtimeA.planManager.create(projectA.canonicalPath, 'A plan', 'isolated');
    runtimeA.scheduledTaskManager.createTask({
      title: 'A task', planIds: [planA.id], initialPrompt: 'run', cliType: 'test',
      scheduledTime: new Date(Date.now() + 120_000), dirPath: projectA.canonicalPath,
    });
    runtimeA.scheduledTaskHistoryManager.append({
      taskId: 'task-a', title: 'A history', initialPrompt: 'run', cliType: 'test',
      dirPath: projectA.canonicalPath, planIds: [planA.id], ranAt: Date.now(), outcome: 'done',
    });
    const memoryA = runtimeA.memoryManager.createForSession(sessionA.id, { tldr: 'A memory', content: 'private' });
    runtimeA.memoryAttachmentManager.add(memoryA.id, { filename: 'private.txt', content: Buffer.from('private') });
    const artifactA = runtimeA.artifactManager.create(sessionA.id, 'A artifact', 'markdown', 'private');
    runtimeA.artifactAttachmentManager.add(artifactA.id, { filename: 'private.txt', content: Buffer.from('private') });
    runtimeA.planAttachmentManager.add(planA.id, { filename: 'private.txt', content: Buffer.from('private') });
    expect(runtimeA.draftManager.append(sessionA.id, 'private draft', 'ai').ok).toBe(true);
    runtimeA.todoManager.add(sessionA.id, 'private todo');
    runtimeA.timeTracker.recordPrompt(sessionA.id, 'user');
    runtimeA.timeTracker.flush();
    const etaWhere = etaWhereOf(sessionA);
    const eta = runtimeA.etaTracker.set(undefined, { minutes: 10 }, etaWhere);
    runtimeA.etaTracker.close(eta, etaWhere, 'cleared');
    const groupA = runtimeA.runtimeGroupManager.create('A group');
    runtimeA.runtimeGroupManager.addSession(groupA.id, sessionA.id);
    runtimeA.recycleBinManager.append({
      sessionId: 'closed-a', name: 'A', cliType: 'test', workingDir: projectA.canonicalPath,
      cliSessionName: 'thread-a', closedAt: Date.now(),
    });
    runtimeA.skillManager.create({ name: 'A skill', type: 'a-skill', allProjects: true, body: 'private' });

    const rangeStart = Date.now() - 86_400_000;
    const rangeEnd = Date.now() + 86_400_000;
    expect(runtimeB.projectStore.list()).toHaveLength(1);
    expect(runtimeB.sessionManager.getAllSessions().map(session => session.id)).toEqual(['session-b']);
    expect(runtimeB.planManager.getForDirectory(projectB.canonicalPath)).toEqual([planB]);
    expect(runtimeB.planManager.getForDirectory(projectA.canonicalPath)).toEqual([]);
    expect(runtimeB.scheduledTaskManager.listTasks()).toEqual([]);
    expect(runtimeB.scheduledTaskHistoryManager.list()).toEqual([]);
    expect(runtimeB.memoryManager.listProjectRecords(projectA.id)).toEqual([]);
    expect(runtimeB.memoryManager.listProjectRecords(projectB.id)).toEqual([]);
    expect(runtimeB.memoryAttachmentManager.list(memoryA.id)).toEqual([]);
    expect(runtimeB.artifactManager.getForSession(sessionA.id)).toEqual([]);
    expect(runtimeB.artifactManager.getForSession('session-b')).toEqual([]);
    expect(runtimeB.artifactAttachmentManager.list(artifactA.id)).toEqual([]);
    expect(runtimeB.planAttachmentManager.list(planB.id)).toEqual([]);
    expect(runtimeB.draftManager.get('session-b').text).toBe('');
    expect(runtimeB.todoManager.list('session-b')).toEqual([]);
    expect(runtimeB.timeTracker.query(rangeStart, rangeEnd)).toEqual([]);
    expect(runtimeB.etaTracker.query(rangeStart, rangeEnd)).toEqual([]);
    expect(runtimeB.runtimeGroupManager.list()).toEqual([]);
    expect(runtimeB.recycleBinManager.list()).toEqual([]);
    expect(runtimeB.skillManager.list().some(skill => skill.name === 'A skill')).toBe(false);
    expect(snapshotTree(configB)).toEqual(bBefore);

    for (const profilePath of Object.values(runtimeA.paths)) {
      expect(profilePath.startsWith(configA)).toBe(true);
    }
  });

  it('clears every live session pointer for unfinished archives and preserves completed landing pointers across reload', () => {
    const config = profileDir('plan-archive-session');
    const globalConfig = profileDir('plan-archive-session-global');
    const loader = configLoader('A', config, globalConfig);
    const runtime = createProfileRuntime({ userProfileId: 'A', configDir: config, configLoader: loader, ptyManager: new PtyManager() });
    runtimes.push(runtime);
    const project = runtime.projectStore.createProject('X:\\coding\\archive-session', 'Archive sessions');
    const addSession = (id: string, currentPlanId?: string) => runtime.sessionManager.addSession({
      id, name: id, cliType: 'test', processId: 1, workingDir: project.canonicalPath,
      ...(currentPlanId ? { currentPlanId } : {}),
    });
    const unfinished = runtime.planManager.create(project.canonicalPath, 'Unfinished', '');
    const unrelated = runtime.planManager.create(project.canonicalPath, 'Unrelated', '');
    addSession('owner', unfinished.id);
    addSession('also-pointing', unfinished.id);
    addSession('other-plan', unrelated.id);
    expect(runtime.planManager.claimPlan(unfinished.id, 'owner')).toBe(true);
    const done = runtime.planManager.create(project.canonicalPath, 'Done', '');
    addSession('done-owner', done.id);
    runtime.planManager.setState(done.id, 'coding');
    expect(runtime.planManager.claimPlan(done.id, 'done-owner')).toBe(true);
    expect(runtime.planManager.completeItem(done.id, 'Finished enough work to archive')).not.toBeNull();
    // Preserve a legacy stored claim too: archiving a completed item must not clear either record.
    done.sessionId = 'done-owner';

    expect(runtime.planManager.delete(unfinished.id)).toBe(true);

    expect(runtime.planManager.getItem(unfinished.id)?.archivedAt).toEqual(expect.any(Number));
    expect(runtime.planManager.getItem(unfinished.id)?.sessionId).toBeUndefined();
    expect(runtime.sessionManager.getSession('owner')?.currentPlanId).toBeUndefined();
    expect(runtime.sessionManager.getSession('also-pointing')?.currentPlanId).toBeUndefined();
    expect(runtime.sessionManager.getSession('other-plan')?.currentPlanId).toBe(unrelated.id);
    expect(runtime.planManager.archiveCompletedForDirectory(project.canonicalPath).map(item => item.id)).toContain(done.id);
    expect(runtime.planManager.getItem(done.id)?.sessionId).toBe('done-owner');
    expect(runtime.sessionManager.getSession('done-owner')?.currentPlanId).toBe(done.id);

    runtime.sessionManager.flushPersist();
    runtime.dispose();
    const reloaded = createProfileRuntime({ userProfileId: 'A', configDir: config, configLoader: loader, ptyManager: new PtyManager() });
    runtimes.push(reloaded);
    reloaded.sessionManager.restoreSessions();
    expect(reloaded.sessionManager.getSession('owner')?.currentPlanId).toBeUndefined();
    expect(reloaded.sessionManager.getSession('also-pointing')?.currentPlanId).toBeUndefined();
    expect(reloaded.sessionManager.getSession('other-plan')?.currentPlanId).toBe(unrelated.id);
    expect(reloaded.sessionManager.getSession('done-owner')?.currentPlanId).toBe(done.id);
  });

  it('hydrates legacy ownership as profile 1 and excludes explicitly foreign rows', () => {
    const sessionFile = join(profileDir('legacy'), 'sessions.yaml');
    mkdirSync(join(sessionFile, '..'), { recursive: true });
    writeFileSync(sessionFile, [
      'sessions:',
      '  - id: legacy',
      '    name: Legacy',
      '    cliType: test',
      '    processId: 1',
      '  - id: foreign',
      '    name: Foreign',
      '    cliType: test',
      '    processId: 2',
      '    userProfileId: B',
    ].join('\n'));

    expect(loadSessions(sessionFile, '1').map(session => [session.id, session.userProfileId]))
      .toEqual([['legacy', '1']]);
  });

  it('uses separate global config instances only when they intentionally share the same loader state', () => {
    const configA = profileDir('shared-a');
    const configB = profileDir('shared-b');
    const globalConfigDir = profileDir('shared-global');
    const loaderA = configLoader('A', configA, globalConfigDir);
    const loaderB = loaderA.createProfileView('B', configB);
    const runtimeA = createProfileRuntime({ userProfileId: 'A', configDir: configA, configLoader: loaderA, ptyManager: new PtyManager() });
    const runtimeB = createProfileRuntime({ userProfileId: 'B', configDir: configB, configLoader: loaderB, ptyManager: new PtyManager() });

    expect(runtimeA.configLoader.getGlobalConfigDir()).toBe(runtimeB.configLoader.getGlobalConfigDir());
    expect(runtimeA.paths.sessionsFile).not.toBe(runtimeB.paths.sessionsFile);
    expect(runtimeA.paths.skillsFile).not.toBe(runtimeB.paths.skillsFile);
  });
});
