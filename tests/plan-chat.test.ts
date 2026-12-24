/**
 * The plan's conversation with real managers behind the real hook receiver:
 * who is told what, who answers, and what is kept.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { unusedPlanAttachmentManager } from './helpers/plan-attachment-manager.js';
import { makeTempRoot } from './helpers/temp-root.js';
import { ConfigLoader } from '../src/config/loader.js';
import { createProfileRuntime } from '../src/electron/profile-runtime-factory.js';
import { HelmControlService } from '../src/mcp/helm-control-service.js';
import { callMcpTool } from '../src/mcp/tools/dispatcher.js';
import { ContextInjector } from '../src/session/hooks/context-injector.js';
import { HookReceiver } from '../src/session/hooks/hook-receiver.js';
import type { ProfileRuntime } from '../src/session/profile-runtime.js';
import { PtyManager } from '../src/session/pty-manager.js';
import type { SessionInfo } from '../src/types/session.js';
import type { PlanChatTargetInput } from '../src/types/plan-chat.js';

const EVERYONE: PlanChatTargetInput = { kind: 'everyone' };

describe('the conversation of a plan', () => {
  let root: string;
  let runtime: ProfileRuntime;
  let injector: ContextInjector;
  let receiver: HookReceiver;
  let planId: string;
  let sent: number;

  const start = () => {
    runtime = createProfileRuntime({
      userProfileId: 'A',
      configDir: join(root, 'profile'),
      configLoader: new ConfigLoader({ userProfileId: 'A', profileConfigDir: join(root, 'profile'), globalConfigDir: join(root, 'global') }),
      ptyManager: new PtyManager(),
    });
    injector = new ContextInjector({
      getSession: (id) => runtime.sessionManager.getSession(id),
      getClaimedPlan: () => null,
      getStartablePlans: () => [],
      getHandover: () => undefined,
      getProjectIdForDirectory: () => null,
      suggest: () => Promise.resolve(null),
      getPlanNotes: () => runtime.planNotes,
      getPlanChat: () => runtime.planChatFeed,
    });
    receiver = new HookReceiver({ respond: (event) => injector.respond(event) });
  };
  const restart = () => {
    runtime.sessionManager.flushPersist();
    runtime.dispose();
    start();
    runtime.sessionManager.restoreSessions();
  };
  const addSession = (id: string, extra: Partial<SessionInfo> = {}) =>
    runtime.sessionManager.addSession({ id, name: `name-${id}`, cliType: 'test', processId: 1, workingDir: root, ...extra });
  const hook = async (session: string, event: string, payload: Record<string, unknown> = {}, cli = 'claude') => {
    const { body } = await receiver.receive({ cli, event, payload }, session);
    const reply = body as { modifiedTransformedPrompt?: string; hookSpecificOutput?: { additionalContext?: string } };
    return reply.hookSpecificOutput?.additionalContext ?? reply.modifiedTransformedPrompt ?? '';
  };
  const toolUse = (session: string, payload: Record<string, unknown> = {}) => hook(session, 'PostToolUse', { tool_name: 'Read', ...payload });
  const send = (text: string, target = EVERYONE) =>
    runtime.planChat.sendFromUser({ requestId: `request-${++sent}`, planId, target, text });
  const read = () => runtime.planChat.read({ planId });
  const entry = (id: string) => read().entries.find((item) => item.id === id);
  const helmLines = () => read().entries.filter((item) => item.from === 'helm').map((item) => item.text);
  const colours = () => Object.fromEntries(read().members.map((member) => [member.sessionId, member.colour]));
  /** Nothing of the conversation can be saved while `run` runs. */
  const withBrokenDisk = async (run: () => unknown) => {
    const dir = join(root, 'profile', 'plan-chats');
    mkdirSync(dir, { recursive: true });
    renameSync(dir, `${dir}-away`);
    writeFileSync(dir, '');
    try { await run(); } finally {
      rmSync(dir);
      renameSync(`${dir}-away`, dir);
    }
  };
  const chatFile = () => join(root, 'profile', 'plan-chats', `${planId}.json`);

  beforeEach(() => {
    root = makeTempRoot('helm-plan-chat-');
    for (const dir of ['profile', 'global']) mkdirSync(join(root, dir));
    writeFileSync(join(root, 'global', 'settings.yaml'), '{}\n');
    writeFileSync(join(root, 'profile', 'cli-types.yaml'), 'test:\n  name: Test\n  displayName: Test\n');
    sent = 0;
    start();
    runtime.projectStore.createProject(root);
    for (const id of ['a', 'b', 'c']) addSession(id);
    planId = runtime.planManager.create(root, 'Shared', '').id;
    runtime.planManager.setState(planId, 'coding');
    for (const id of ['a', 'b']) runtime.planManager.claimPlan(planId, id);
  });
  afterEach(() => {
    runtime.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  it('tells everyone on the plan once, whole, and again after a compaction', async () => {
    const text = `Use the short timeout.\n${'x'.repeat(3_900)} END`;
    const { entryId } = send(text);
    const lead = await toolUse('a');
    expect(lead).toContain(text);
    expect(lead).toContain(`plan_reply {"messageId": "${entryId}"`);
    expect(await toolUse('b', { agent_id: 'sub-1' })).not.toContain('HELM_PLAN_CHAT');
    const other = await hook('b', 'UserPromptSubmit', { prompt: 'go on' });
    expect(other).toContain(text);
    expect(other).toContain('"name-a" answers, so do not reply');
    for (const id of ['a', 'b', 'c']) expect(await toolUse(id)).not.toContain('HELM_PLAN_CHAT');
    expect(entry(entryId)).toMatchObject({ seen: { count: 2, of: 2 }, answered: false });

    restart();
    expect(await toolUse('b')).not.toContain('HELM_PLAN_CHAT');
    await hook('b', 'PreCompact', { trigger: 'auto' });
    expect(await hook('b', 'SessionStart', { source: 'compact' })).toContain(text);
    expect(entry(entryId)).toMatchObject({ seen: { count: 2, of: 2 } });
  });

  it('says how many work in the huddle, and nothing for sessions that only share the plan', () => {
    expect(read().plan).not.toHaveProperty('huddle');
    runtime.sessionManager.updateSession('a', { factoryBranch: 'P-1' });
    runtime.sessionManager.updateSession('b', { factoryBranch: 'P-1-h2', factoryLeadBranch: 'P-1' });
    runtime.planManager.claimPlan(planId, 'c');
    expect(read().members).toHaveLength(3);
    expect(read().plan.huddle).toBe(2);
    expect(runtime.planChat.notebook({ planId }).plan.huddle).toBe(2);
  });

  it('keeps messages that do not fit one hook, in order, and reaches Copilot and API sessions', async () => {
    for (const n of [1, 2]) send(`message ${n} ${'x'.repeat(3_500)}`);
    const first = await toolUse('a');
    expect(first).toContain('message 1');
    expect(first).not.toContain('message 2');
    expect(await toolUse('a')).toContain('message 2');
    expect(await hook('b', 'userPromptSubmitted', { prompt: 'go' }, 'copilot')).not.toContain('message 1');
    const prompt = await hook('b', 'UserPromptTransformed', { transformedPrompt: 'the prompt' }, 'copilot');
    expect(prompt).toMatch(/^the prompt[\s\S]*message 1/);
    expect(await injector.promptContext('b', 'go')).toContain('message 2');
  });

  it('takes one answer to a message for everyone, from the lead', async () => {
    const { entryId } = send('How far are you?');
    expect(() => runtime.planChat.reply('b', 'Half way', entryId)).toThrow('"name-a" gives it');
    expect(() => runtime.planChat.reply('c', 'Half way')).toThrow('not on an open plan');
    const replies: unknown[] = [];
    runtime.planChat.on('reply', (reply) => replies.push(reply));
    runtime.planChat.reply('a', 'Half way');
    expect(replies).toEqual([{ planId, sessionId: 'a', text: 'Half way' }]);
    expect(read().entries.at(-1)).toMatchObject({ from: 'session', author: { sessionId: 'a' }, lead: true, replyTo: entryId });
    expect(entry(entryId)).toMatchObject({ answered: true });
    expect(() => runtime.planChat.reply('b', 'No, less', entryId)).toThrow('already answered');
    expect(() => runtime.planChat.reply('a', 'Again')).toThrow('No message from the user is waiting');
  });

  it('writes a tool call down as the session that made it, whatever the call says', async () => {
    const service = new HelmControlService(
      runtime.planManager, runtime.sessionManager, new PtyManager(), runtime.configLoader, unusedPlanAttachmentManager(),
    );
    service.setPlanChat(runtime.planChat);
    const deps = { service, setPlanStateWithValidation: () => undefined, completePlanWithValidation: () => undefined };
    const { entryId } = send('How far are you?');
    const call = { message: 'Half way', messageId: entryId, from: 'user', sessionId: 'b' };
    await expect(callMcpTool(deps, 'plan_reply', call, {})).rejects.toThrow();
    await callMcpTool(deps, 'plan_reply', call, { sessionId: 'a' });
    expect(read().entries.slice(1)).toMatchObject([{ from: 'session', author: { sessionId: 'a' }, text: 'Half way' }]);
  });

  it('asks the next member when the lead is frozen', async () => {
    const { entryId } = send('How far are you?');
    expect(await toolUse('b')).not.toContain('You give the user the one answer');
    runtime.sessionManager.setSessionFrozen('a', true);
    expect(await toolUse('b')).toContain('You give the user the one answer');
    runtime.planChat.reply('b', 'Half way', entryId);
    expect(entry(entryId)).toMatchObject({ answered: true });
  });

  it('brings a message for one session to it and a copy to the manager, once each', async () => {
    addSession('sm', { factoryId: 'f', factoryRoleId: 'sequence-manager' });
    for (const id of ['a', 'b']) runtime.sessionManager.updateSession(id, { factoryId: 'f', createdBySessionId: 'sm' });
    const { entryId } = send('Stop the soak test', { kind: 'session', sessionId: 'b' });
    expect(await toolUse('a')).not.toContain('soak test');
    expect(await toolUse('b')).toMatch(/to you\. You give the user the one answer[\s\S]*Stop the soak test/);
    expect(await toolUse('sm')).toMatch(/to "name-b"\. For your information[\s\S]*Stop the soak test/);
    expect(await toolUse('sm')).not.toContain('soak test');
    expect(() => runtime.planChat.reply('a', 'Stopped', entryId)).toThrow('"name-b" gives it');
    runtime.planChat.reply('b', 'Stopped', entryId);
    // The manager's copy is not a member's reading.
    expect(entry(entryId)).toMatchObject({ seen: { count: 1, of: 1 }, answered: true });
  });

  it('puts a question first in the pool, and only its taker answers', async () => {
    const own = runtime.memoryManager.createForSession('a', { kind: 'question', tldr: 'which port?', content: '' }).id;
    const { entryId } = send('Is the battery saver involved?', { kind: 'question' });
    const pool = runtime.planChat.notebook({ planId }).open;
    expect(pool.map((note) => note.id)).toEqual([expect.any(String), own]);
    const noteId = pool[0].id;
    expect(pool[0]).not.toHaveProperty('author');

    const text = await toolUse('b');
    expect(text).toContain(`memory_take {"id": "${noteId}"}`);
    // Once, by the conversation: the note feed does not announce it as well.
    expect(text.split('battery saver')).toHaveLength(2);
    expect(() => runtime.planChat.reply('b', 'No', entryId)).toThrow('Take it first');
    runtime.notePool.take('b', noteId);
    expect(entry(entryId)).toMatchObject({ takenBy: { sessionId: 'b' }, answered: false });
    expect(read().members.find((member) => member.sessionId === 'b')).toMatchObject({ taken: { noteId } });
    expect(await toolUse('b')).toContain('You give the user the one answer');
    expect(() => runtime.planChat.reply('a', 'No', entryId)).toThrow('"name-b" gives it');

    const fact = runtime.memoryManager.createForSession('b', {
      kind: 'fact', tldr: 'the saver is off', content: '', evidence: { quote: 'off', source: 'settings' },
    }).id;
    runtime.notePool.answer('b', noteId, fact);
    runtime.planChat.reply('b', 'No, it is off', entryId);
    expect(read().entries.slice(-2)).toMatchObject([
      { from: 'fact', noteId: fact, text: 'the saver is off' },
      { from: 'session', replyToKind: 'question', factsAdded: 1 },
    ]);
  });

  it('tells both screens when a taken note goes back, and which note nobody can take', () => {
    const id = runtime.memoryManager.createForSession('a', { kind: 'question', tldr: 'which port?', content: '' }).id;
    const note = () => runtime.planChat.notebook({ planId }).open[0];
    runtime.notePool.take('b', id);
    const { at, releasesAt } = note().taken!;
    expect(releasesAt).toBe(at + runtime.configLoader.getNotePoolLimits().releaseMinutes * 60_000);
    expect(read().members.find((member) => member.sessionId === 'b')!.taken).toMatchObject({ noteId: id, releasesAt });

    runtime.notePool.putBack('b', id, 'looked, nothing');
    expect(note()).not.toHaveProperty('stuck');
    for (let n = 0; n < 2; n++) { runtime.notePool.take('b', id); runtime.notePool.putBack('b', id, 'looked, nothing'); }
    expect(note()).toMatchObject({ id, stuck: true, tries: 3 });
  });

  it('leaves the answer to who settled the question, whoever wrote the fact', async () => {
    const { entryId } = send('Is the saver on?', { kind: 'question' });
    const noteId = runtime.planChat.notebook({ planId }).open[0].id;
    runtime.notePool.take('b', noteId);
    const fact = runtime.memoryManager.createForSession('a', {
      kind: 'fact', tldr: 'the saver is off', content: '', evidence: { quote: 'off', source: 'settings' },
    }).id;
    runtime.notePool.answer('b', noteId, fact);
    restart();
    // Settled is not answered: the user has read nothing yet.
    expect(entry(entryId)).toMatchObject({ answered: false, takenBy: { sessionId: 'b' } });
    expect(await toolUse('a')).not.toContain('HELM_PLAN_CHAT');
    expect(await toolUse('b')).toContain('You give the user the one answer');
    expect(() => runtime.planChat.reply('a', 'No', entryId)).toThrow('"name-b" gives it');
    runtime.planManager.releaseClaimsForSession('b');
    runtime.planChat.reply('a', 'No, it is off', entryId);
    expect(entry(entryId)).toMatchObject({ answered: true });
  });

  it('finds the question of a failed send again, with the work done on it', async () => {
    const request = { requestId: 'request-x', planId, target: { kind: 'question' }, text: 'Why?' };
    await withBrokenDisk(() => expect(() => runtime.planChat.sendFromUser(request)).toThrow());
    const [{ id: noteId }] = runtime.notePool.poolOf(planId);
    runtime.notePool.take('b', noteId);
    restart();
    expect(() => runtime.planChat.sendFromUser({ ...request, text: 'Other' })).toThrow('already used');
    runtime.planChat.sendFromUser(request);
    expect(runtime.planChat.notebook({ planId }).open).toMatchObject([{ id: noteId, taken: { sessionId: 'b' } }]);
    expect(entry('request-x')).toMatchObject({ noteId });
  });

  it('brings a message again when it could not be written down that it was told', async () => {
    send('Use the short timeout');
    await withBrokenDisk(async () => expect(await toolUse('b')).not.toContain('HELM_PLAN_CHAT'));
    expect(entry('request-1')).toMatchObject({ seen: { count: 0 } });
    expect(await toolUse('b')).toContain('Use the short timeout');
  });

  it('keeps a message nobody can read for the next session that joins', async () => {
    for (const id of ['a', 'b']) runtime.planManager.releaseClaimsForSession(id);
    expect(send('Start with the log')).toMatchObject({ waiting: 'nobody' });
    expect(helmLines()).toEqual([expect.stringContaining('Nobody is on this plan')]);
    restart();
    runtime.planManager.claimPlan(planId, 'c');
    expect(await toolUse('c')).toMatch(/You give the user the one answer[\s\S]*Start with the log/);
    expect(entry('request-1')).not.toHaveProperty('waiting');
    expect(helmLines()).toHaveLength(1);
  });

  it('says once why a frozen, stalled or departed session does not read its message', () => {
    runtime.sessionManager.setSessionFrozen('b', true);
    expect(send('Look at the log', { kind: 'session', sessionId: 'b' })).toMatchObject({ waiting: 'frozen' });
    runtime.sessionManager.updateSession('b', { name: 'name-b' });
    runtime.sessionManager.setSessionFrozen('b', false);
    expect(entry('request-1')).not.toHaveProperty('waiting');
    runtime.sessionManager.removeSession('b');
    expect(entry('request-1')).toMatchObject({ waiting: 'left', target: { sessionId: 'b', name: 'name-b' } });
    expect(helmLines()).toEqual([expect.stringContaining('is frozen'), expect.stringContaining('left the plan')]);
    expect(() => send('And now?', { kind: 'session', sessionId: 'b' })).toThrow('no longer on this plan');
  });

  it('passes over a session that is out of quota, and says when a message waits for one', async () => {
    const quota = (id: string, out: boolean) =>
      runtime.sessionManager.updateSession(id, { hookStall: out ? { at: 1, reason: 'rate_limit' } : undefined });
    quota('a', true);
    const { entryId } = send('How far are you?');
    expect(entry(entryId)).not.toHaveProperty('waiting');
    expect(await toolUse('b')).toContain('You give the user the one answer');
    runtime.planChat.reply('b', 'Half way', entryId);

    expect(send('Look at the log', { kind: 'session', sessionId: 'a' })).toMatchObject({ waiting: 'quota' });
    quota('b', true);
    expect(send('Anybody?')).toMatchObject({ waiting: 'unavailable' });
    expect(helmLines()).toEqual(['name-a is out of quota. Your message waits for it.', expect.stringContaining('Everybody on this plan')]);

    quota('a', false);
    expect(await toolUse('a')).toMatch(/Look at the log[\s\S]*Anybody\?/);
    for (const id of ['request-2', 'request-3']) expect(entry(id)).not.toHaveProperty('waiting');
  });

  it('keeps each colour while sessions join and leave', () => {
    send('hello');
    expect(colours()).toEqual({ a: 1, b: 2 });
    runtime.sessionManager.removeSession('a');
    expect(colours()).toEqual({ b: 2 });
    runtime.planManager.claimPlan(planId, 'c');
    expect(colours()).toEqual({ b: 2, c: 1 });
    restart();
    expect(colours()).toEqual({ b: 2, c: 1 });
  });

  it('sends the same request once, and refuses closed and unknown plans', () => {
    const request = { requestId: 'request-x', planId, target: { kind: 'question' }, text: 'Why?' };
    const first = runtime.planChat.sendFromUser(request);
    restart();
    expect(runtime.planChat.sendFromUser(request)).toEqual(first);
    expect(runtime.planChat.notebook({ planId }).open).toHaveLength(1);
    expect(() => runtime.planChat.sendFromUser({ ...request, text: 'Other' })).toThrow('already used');
    expect(() => runtime.planChat.sendFromUser({ ...request, planId: '../../secrets' })).toThrow('Plan not found');
    runtime.planManager.completeItem(planId, 'All of it is done');
    expect(() => send('One more thing')).toThrow('closed');
    expect(read()).toMatchObject({ plan: { open: false } });
  });

  it('keeps what a newer Helm wrote in the file', () => {
    send('first');
    const file = JSON.parse(readFileSync(chatFile(), 'utf8'));
    file.pinned = true;
    file.entries[0].mood = 'calm';
    file.people.a.avatar = 'owl';
    file.entries.push({ id: 'new', at: 1, from: 'poll', options: [1] });
    runtime.dispose();
    writeFileSync(chatFile(), JSON.stringify(file));
    start();
    runtime.sessionManager.restoreSessions();
    send('second');
    const after = JSON.parse(readFileSync(chatFile(), 'utf8'));
    expect(after).toMatchObject({ pinned: true, people: { a: { avatar: 'owl' } } });
    expect(after.entries[0]).toMatchObject({ text: 'first', mood: 'calm' });
    expect(after.entries).toContainEqual({ id: 'new', at: 1, from: 'poll', options: [1] });
  });
});
