/** Which sessions Helm wakes for the user's message, and what a CLI without hooks is given. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot } from './helpers/temp-root.js';
import { ConfigLoader } from '../src/config/loader.js';
import { UserProfileStore } from '../src/config/user-profile-store.js';
import { ProfileRuntimeComposition } from '../src/electron/profile-runtime-composition.js';
import type { PlanChatWakerDeps } from '../src/session/plan-chat/plan-chat-waker.js';
import { PlanChatWaker } from '../src/session/plan-chat/plan-chat-waker.js';
import type { ProfileRuntime } from '../src/session/profile-runtime.js';
import { unsentInput } from '../src/session/unsent-input.js';
import { PtyManager } from '../src/session/pty-manager.js';
import type { SessionInfo } from '../src/types/session.js';
import type { PlanChatTargetInput } from '../src/types/plan-chat.js';
import { getProfileConfigDir } from '../src/utils/app-paths.js';

const EVERYONE: PlanChatTargetInput = { kind: 'everyone' };
const SETTLED = 2_000;

describe('waking sessions for the user\'s message', () => {
  let root: string;
  let composition: ProfileRuntimeComposition;
  let runtime: ProfileRuntime;
  let ptyManager: PtyManager;
  let planId: string;
  let sent: number;

  const add = (id: string, extra: Partial<SessionInfo> = {}) => {
    runtime.sessionManager.addSession({
      id, name: id, cliType: 'test', processId: 1, workingDir: root, hooked: true, activityLevel: 'idle', ...extra,
    });
    runtime.planManager.claimPlan(planId, id);
  };
  const update = (id: string, updates: Partial<SessionInfo>) => runtime.sessionManager.updateSession(id, updates);
  const send = (text: string, target = EVERYONE) =>
    runtime.planChat.sendFromUser({ requestId: `request-${++sent}`, planId, target, text });
  /** What the hook of the woken session does. */
  const read = (id: string) => runtime.planChatFeed.next(id)?.sent();

  beforeEach(() => {
    vi.useFakeTimers();
    root = makeTempRoot('helm-plan-waker-');
    const globalConfigDir = join(root, 'Helm', 'config');
    const profileDir = getProfileConfigDir('1', root);
    for (const dir of [globalConfigDir, profileDir]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(globalConfigDir, 'settings.yaml'), '{}\n');
    writeFileSync(join(profileDir, 'cli-types.yaml'), 'test:\n  name: Test\n  displayName: Test\n');
    ptyManager = new PtyManager();
    composition = new ProfileRuntimeComposition({
      configLoader: new ConfigLoader({ userProfileId: '1', profileConfigDir: profileDir, globalConfigDir }),
      userProfileStore: new UserProfileStore(globalConfigDir),
      ptyManager,
    });
    runtime = composition.getRequiredRuntime('1');
    runtime.projectStore.createProject(root);
    planId = runtime.planManager.create(root, 'Shared', '').id;
    runtime.planManager.setState(planId, 'coding');
    sent = 0;
  });
  afterEach(() => {
    composition.dispose();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  describe('by the rules', () => {
    let lines: Array<{ id: string; line: string }>;
    let arrives: boolean;
    let refusal: string | null;
    let waker: PlanChatWaker;
    const woken = () => lines.splice(0).map(({ id }) => id);

    beforeEach(() => {
      lines = [];
      arrives = true;
      refusal = null;
      const deps: PlanChatWakerDeps = {
        chat: runtime.planChat,
        feed: runtime.planChatFeed,
        getPlan: (id) => runtime.planManager.getItem(id),
        whyNotType: async () => refusal,
        send: async (id, line, guard) => {
          await guard.check();
          lines.push({ id, line });
          guard.onTextWritten();
          return arrives;
        },
      };
      waker = new PlanChatWaker(deps);
    });
    afterEach(() => waker.dispose());

    it('wakes the one who answers, once, when nobody works', async () => {
      add('a'); add('b');
      send('How far are you?');
      await vi.advanceTimersByTimeAsync(0);
      expect(lines[0].line).not.toContain('How far');
      expect(woken()).toEqual(['a']);
      read('a');
      update('b', { activityLevel: 'active' });
      update('b', { activityLevel: 'idle' });
      await vi.advanceTimersByTimeAsync(SETTLED);
      expect(woken()).toEqual([]);
      update('a', { frozen: true });
      await vi.advanceTimersByTimeAsync(SETTLED);
      expect(woken()).toEqual(['b']);
    });

    it('wakes nobody while a member works, and the lead once all are quiet', async () => {
      add('a'); add('b', { activityLevel: 'active' });
      send('How far are you?');
      await vi.advanceTimersByTimeAsync(SETTLED);
      expect(woken()).toEqual([]);
      update('b', { activityLevel: 'idle' });
      await vi.advanceTimersByTimeAsync(SETTLED);
      expect(woken()).toEqual(['a']);
    });

    it('wakes the picked session whoever else works, but not a frozen one until it thaws', async () => {
      add('a', { activityLevel: 'active' }); add('b', { frozen: true });
      send('Stop the test', { kind: 'session', sessionId: 'b' });
      await vi.advanceTimersByTimeAsync(SETTLED);
      expect(woken()).toEqual([]);
      update('b', { frozen: false, activityLevel: 'idle' });
      await vi.advanceTimersByTimeAsync(SETTLED);
      expect(woken()).toEqual(['b']);
    });

    it('wakes the next one when the lead is out of quota, and the picked one once it can work again', async () => {
      const stall = { at: 1, reason: 'rate_limit' };
      add('a', { hookStall: stall }); add('b');
      send('How far are you?');
      await vi.advanceTimersByTimeAsync(SETTLED);
      expect(woken()).toEqual(['b']);
      read('b');
      send('Stop the test', { kind: 'session', sessionId: 'a' });
      await vi.advanceTimersByTimeAsync(SETTLED);
      expect(woken()).toEqual([]);
      update('a', { hookStall: undefined });
      await vi.advanceTimersByTimeAsync(SETTLED);
      expect(woken()).toEqual(['a']);
    });

    it('wakes the first member for a question nobody has taken, once', async () => {
      add('a'); add('b');
      send('Is the saver on?', { kind: 'question' });
      await vi.advanceTimersByTimeAsync(0);
      expect(woken()).toEqual(['a']);
      read('a');
      await vi.advanceTimersByTimeAsync(SETTLED * 3);
      expect(woken()).toEqual([]);
    });

    it('tries again after a failed delivery, and gives up in the end', async () => {
      add('a');
      arrives = false;
      send('Hello');
      await vi.advanceTimersByTimeAsync(31_000);
      expect(woken()).toEqual(['a', 'a']);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(woken()).toHaveLength(3);
      arrives = true;
      send('Hello?');
      await vi.advanceTimersByTimeAsync(600_000);
      expect(woken()).toEqual(['a']);
    });

    it('waits as long as typing is not safe, without giving up', async () => {
      add('a');
      refusal = 'unsent text of the user';
      send('Hello');
      await vi.advanceTimersByTimeAsync(600_000);
      expect(woken()).toEqual([]);
      refusal = null;
      await vi.advanceTimersByTimeAsync(31_000);
      expect(woken()).toEqual(['a']);
    });

    it('wakes again for the messages the first prompt had no room for, and then stops', async () => {
      add('a', { frozen: true });
      for (const n of [1, 2]) send(`message ${n} ${'x'.repeat(3_500)}`);
      update('a', { frozen: false });
      await vi.advanceTimersByTimeAsync(SETTLED);
      expect(woken()).toEqual(['a']);
      expect(runtime.planChatFeed.next('a')?.text).toContain('message 1');
      read('a');
      await vi.advanceTimersByTimeAsync(SETTLED);
      expect(woken()).toEqual(['a']);
      // Its hooks bring nothing this time: one wake for each message is the end of it.
      await vi.advanceTimersByTimeAsync(600_000);
      expect(woken()).toEqual([]);
    });

    it('reminds the one who settled a question of the answer, once', async () => {
      add('a'); add('b');
      const { entryId } = send('Is the saver on?', { kind: 'question' });
      await vi.advanceTimersByTimeAsync(0);
      read('a'); read('b');
      const [{ id: noteId }] = runtime.notePool.poolOf(planId);
      runtime.notePool.take('b', noteId);
      read('b');
      const fact = runtime.memoryManager.createForSession('a', {
        kind: 'fact', tldr: 'the saver is off', content: '', evidence: { quote: 'off', source: 'settings' },
      }).id;
      update('b', { activityLevel: 'active' });
      runtime.notePool.answer('b', noteId, fact);
      await vi.advanceTimersByTimeAsync(SETTLED);
      lines.length = 0;
      update('b', { activityLevel: 'idle' });
      await vi.advanceTimersByTimeAsync(SETTLED);
      expect(lines).toEqual([{ id: 'b', line: expect.stringContaining(`plan_reply {"messageId": "${entryId}"`) }]);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(woken()).toEqual(['b']);
    });
  });

  it('types neither text nor Enter into a terminal with unsent text of the user', async () => {
    ptyManager.has = () => true;
    ptyManager.getTerminalViewport = async () => [];
    const written: string[] = [];
    let startDraft = false;
    // The guard where the real one stands: before every write.
    ptyManager.deliverText = async (id, text, options) => {
      await options!.guard!.check();
      written.push(text || 'ENTER');
      if (text) options!.guard!.onTextWritten();
      if (startDraft) unsentInput.typed(id, 'wait');
    };
    runtime.sessionManager.emit('sessions:restored', { loaded: true });
    try {
      add('a', { lastPromptAt: Date.now() + 1 });
      unsentInput.typed('a', 'my draft');
      send('How far are you?');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(written).toEqual([]);
      unsentInput.clear('a');
      startDraft = true;
      await vi.advanceTimersByTimeAsync(31_000);
      expect(written).toEqual([expect.stringContaining('The user wrote to')]);
    } finally {
      unsentInput.clear('a');
    }
  });

  it('gives a CLI without hooks the whole message on one line, its braces as text, and never twice', async () => {
    ptyManager.has = () => true;
    const written: string[] = [];
    ptyManager.getTerminalViewport = async () => [];
    ptyManager.deliverText = async (_id, text, options) => {
      await options!.guard!.check();
      written.push(text);
      if (text) options!.guard!.onTextWritten();
    };
    runtime.sessionManager.emit('sessions:restored', { loaded: true });
    ptyManager.write = (_id: string, text: string) => { written.push(text); };
    add('a', { hooked: false, activityLevel: 'active', lastPromptAt: Date.now() + 1 });
    const { entryId } = send('Press {Enter}\nthen {Ctrl+C}');
    await vi.advanceTimersByTimeAsync(SETTLED);
    expect(written).toEqual([]);
    update('a', { activityLevel: 'idle' });
    await vi.advanceTimersByTimeAsync(SETTLED);
    const text = written.join('');
    expect(text).toContain('Press {Enter} then {Ctrl+C}');
    expect(text.trimEnd()).not.toMatch(/[\r\n\x03]/);
    expect(text).toContain(`plan_reply {"messageId": "${entryId}"`);
    // This terminal echoes nothing, so the delivery itself tries once more and then cannot tell.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(runtime.planChat.read({ planId }).entries[0]).toMatchObject({ seen: { count: 1, of: 1 } });
    written.length = 0;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(written).toEqual([]);
  });
});
