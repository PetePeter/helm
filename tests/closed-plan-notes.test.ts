/**
 * What becomes of a plan's notes when it closes: facts, dead ends and ideas
 * stay, guesses leave recall until it is reopened, and a direct follow-up is
 * told about them. Real profile runtime on real files, so the wiring is tested.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot } from './helpers/temp-root.js';
import { ConfigLoader } from '../src/config/loader.js';
import { createProfileRuntime } from '../src/electron/profile-runtime-factory.js';
import { HelmMemoryService } from '../src/mcp/services/helm-memory-service.js';
import { clearCompletedPlans } from '../src/session/plan-cleanup.js';
import { HelmControlService } from '../src/mcp/helm-control-service.js';
import { LocalhostMcpServer } from '../src/mcp/localhost-mcp-server.js';
import { mintSessionAuthToken } from '../src/mcp/session-auth.js';
import { PtyManager } from '../src/session/pty-manager.js';
import { SuggestedPlanService } from '../src/session/suggested-plan-service.js';
import type { CreateMemoryInput } from '../src/session/memory-manager.js';

const EVIDENCE = { quote: '3 of 3 runs passed', source: 'bench log' };
const DONE = 'finished the work';

describe('notes of a closed plan', () => {
  let root: string;
  let repo: string;
  let runtime: ReturnType<typeof createProfileRuntime>;
  let memories: HelmMemoryService;

  const open = () => {
    const configDir = join(root, 'profile');
    const globalConfigDir = join(root, 'global');
    for (const dir of [configDir, globalConfigDir]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(globalConfigDir, 'settings.yaml'), '{}\n');
    writeFileSync(join(configDir, 'cli-types.yaml'), 'test:\n  name: Test\n  displayName: Test\n');
    runtime = createProfileRuntime({
      userProfileId: 'A', configDir, ptyManager: new PtyManager(),
      configLoader: new ConfigLoader({ userProfileId: 'A', profileConfigDir: configDir, globalConfigDir }),
    });
    memories = new HelmMemoryService(runtime.memoryManager, runtime.memoryAttachmentManager);
    runtime.projectStore.resolveForPath(repo);
    runtime.projectStore.save();
    for (const id of ['worker', 'other']) {
      if (!runtime.sessionManager.getSession(id)) {
        runtime.sessionManager.addSession({ id, name: id, cliType: 'test', processId: 1, workingDir: repo });
      }
    }
  };
  const reopenHelm = () => {
    runtime.dispose();
    open();
  };
  const memoriesFile = () => runtime.paths.memoriesFile;
  const plans = () => runtime.planManager;
  const startPlan = (title = 'Source') => {
    const plan = plans().create(repo, title, '');
    plans().setState(plan.id, 'coding');
    plans().claimPlan(plan.id, 'worker');
    runtime.sessionManager.updateSession('worker', { currentPlanId: plan.id });
    return plan;
  };
  const note = (kind: CreateMemoryInput['kind'], tldr: string, sessionId = 'worker') =>
    memories.createMemory(sessionId, {
      kind, tldr, content: `lantern ${tldr}`,
      ...(kind === 'fact' ? { evidence: EVIDENCE } : {}), ...(kind === 'deadend' ? { scope: 'here' } : {}),
    });
  /** Every way a session comes across a note without asking for that note or its plan. */
  const recalled = () => {
    const ids = {
      list: memories.listMemorySummaries('other').map(r => r.id).sort(),
      search: memories.searchMemories('other', 'lantern', { includeDormant: true }).hits.map(h => h.id).sort(),
      regex: memories.searchMemories('other', 'lantern', { regex: true }).hits.map(h => h.id).sort(),
    };
    expect(ids.search).toEqual(ids.list);
    expect(ids.regex).toEqual(ids.list);
    return ids.list;
  };
  const handover = (planId: string, reader: string | undefined = 'worker') =>
    plans().getHandovers(planId, reader).handovers?.[0]?.notes ?? '';
  type Call = (caller: string | null, name: string, args: Record<string, unknown>) => Promise<string>;
  /** The real MCP server; a null caller is a shared-token client without an identity. */
  const withMcp = async (run: (call: Call, service: HelmControlService) => Promise<void>) => {
    const service = new HelmControlService(
      plans(), runtime.sessionManager, {} as never, runtime.configLoader, runtime.planAttachmentManager, undefined, runtime.projectStore,
    );
    service.setMemoryManager(runtime.memoryManager, runtime.memoryAttachmentManager, runtime.artifactTempRegistry);
    const server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
    await server.start();
    try {
      await run(async (caller, name, args) => {
        const token = caller === null ? 'secret-token' : mintSessionAuthToken('secret-token', caller, caller);
        const response = await fetch(`http://127.0.0.1:${server.getAddress()!.port}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
        return JSON.stringify(await response.json());
      }, service);
    } finally {
      await server.close();
    }
  };

  beforeEach(() => {
    root = makeTempRoot('helm-plan-notes-');
    repo = join(root, 'repo');
    mkdirSync(repo);
    open();
  });
  afterEach(() => {
    runtime.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['completed', (id: string) => plans().completeItem(id, DONE)],
    ['archived unfinished', (id: string) => plans().archivePlan(id)],
    ['completed, then cleared away', (id: string) => {
      plans().completeItem(id, DONE);
      clearCompletedPlans(plans(), repo);
    }],
  ])('keeps everything but the guess in recall once the plan is %s', (_how, close) => {
    const plan = startPlan();
    const kept = (['fact', 'deadend', 'idea', undefined] as const).map(kind => note(kind, `kept ${kind}`).id).sort();
    const guess = note('guess', 'a hunch').id;
    expect(recalled()).toEqual([...kept, guess].sort());
    const before = readFileSync(memoriesFile(), 'utf8');

    close(plan.id);

    expect(recalled()).toEqual(kept);
    // Closing writes nothing: no note is changed, so none can be lost.
    expect(readFileSync(memoriesFile(), 'utf8')).toBe(before);
    reopenHelm();
    expect(recalled()).toEqual(kept);
    expect(memories.listMemorySummaries('other', { planId: plan.id }).map(r => r.id)).toContain(guess);
    // The user's window and a full export must not look as if the guess was deleted.
    expect(memories.graphAllMemories('other').records.map(r => r.id)).toContain(guess);
    expect(memories.exportMemories('other', 'markdown').content).toContain('a hunch');
  });

  it('treats a rejected suggestion like any closed plan', () => {
    const suggestions = new SuggestedPlanService(plans());
    const plan = suggestions.createSuggested({ dirPath: repo, title: 'Maybe', description: '' });
    const guess = note('guess', 'a hunch').id;
    // A suggestion can not be claimed, so its link can only come from the file.
    const file = JSON.parse(readFileSync(memoriesFile(), 'utf8'));
    file.records[0].planId = plan.id;
    writeFileSync(memoriesFile(), JSON.stringify(file));
    reopenHelm();
    expect(recalled()).toEqual([guess]);
    new SuggestedPlanService(plans()).reject(plan.id);
    expect(recalled()).toEqual([]);
  });

  it('brings the guesses back on reopen, but not one the user set aside by hand', () => {
    const plan = startPlan();
    const guess = note('guess', 'a hunch').id;
    const aside = note('guess', 'set aside').id;
    memories.setMemoryDormant('worker', aside, true);
    plans().completeItem(plan.id, DONE);
    expect(plans().completeItem(plan.id, 'a second completion')).toBeNull();
    plans().reopenItem(plan.id);
    expect(memories.listMemorySummaries('other').map(r => r.id)).toEqual([guess]);
    expect(runtime.memoryManager.getRecord(aside)?.dormantSince).toEqual(expect.any(Number));
  });

  it('leaves guesses of other plans and of no plan alone', () => {
    const loose = note('guess', 'no plan', 'other').id;
    const first = startPlan('First');
    const settled = note('guess', 'of the first').id;
    plans().completeItem(first.id, DONE);
    startPlan('Second');
    const active = note('guess', 'of the second').id;
    expect(recalled()).toEqual([loose, active].sort());
    expect(recalled()).not.toContain(settled);
  });

  it('still opens and settles a guess by id; reading alone does not bring it back', () => {
    const plan = startPlan();
    const guess = note('guess', 'a hunch').id;
    const fact = note('fact', 'checked').id;
    memories.linkMemory('worker', fact, guess);
    plans().completeItem(plan.id, DONE);

    expect(memories.getMemory('other', guess)?.entries[0]?.record?.id).toBe(guess);
    expect(memories.graphMemory('other', guess)).not.toBeNull();
    expect(recalled()).toEqual([fact]);
    expect(memories.getMemory('other', fact, 1)?.entries.map(e => e.record?.id)).not.toContain(guess);
    expect(memories.createLinkableMemory('other', { tldr: 'a hunch', content: 'lantern a hunch' }).similar.map(h => h.id))
      .not.toContain(guess);

    memories.updateMemory('other', guess, { kind: 'fact', evidence: EVIDENCE });
    expect(recalled()).toContain(guess);
  });

  it('tells the caller of plan_complete how many guesses are open, and completes either way', async () => {
    await withMcp(async (call, service) => {
      const complete = (uuid: string) => call('worker', 'plan_complete', { uuid, documentation: DONE });
      const withGuesses = startPlan('With guesses');
      note('guess', 'one');
      note('guess', 'two');
      note('fact', 'three');
      expect(await complete(withGuesses.id)).toMatch(/openGuesses.{1,20}count\W+2\b/);
      const without = startPlan('Without');
      expect(await complete(without.id)).not.toContain('openGuesses');
      const failing = startPlan('Failing count');
      note('guess', 'four');
      vi.spyOn(service, 'countOpenGuesses').mockImplementation(() => { throw new Error('store is gone'); });
      expect(await complete(failing.id)).not.toContain('openGuesses');
      for (const plan of [withGuesses, without, failing]) expect(plans().getItem(plan.id)?.status).toBe('done');
    });
  });

  describe('handover to the follow-up', () => {
    const withFollowUp = () => {
      const source = startPlan();
      const next = plans().create(repo, 'Next', '');
      plans().addDependency(source.id, next.id);
      return { source, next };
    };

    it('lists what was proven, then what never was, and stops when the plan reopens', () => {
      const { source, next } = withFollowUp();
      const fact = note('fact', 'the timer stops').id;
      const deadend = note('deadend', 'a longer timeout').id;
      const guess = note('guess', 'the socket leaks').id;
      note('idea', 'show it in the title');
      const aside = note('fact', 'set aside');
      memories.setMemoryDormant('worker', aside.id, true);
      plans().completeItem(source.id, DONE);

      const [proven, unproven] = handover(next.id).split('Unproven');
      expect(proven.startsWith(DONE)).toBe(true);
      expect(proven).toContain(`- fact ${fact}: "the timer stops"`);
      expect(proven).toContain(`- deadend ${deadend}: "a longer timeout" (scope: "here")`);
      expect(unproven).toContain(`- guess ${guess}: "the socket leaks"`);
      expect(proven).not.toContain(guess);
      expect(handover(next.id)).not.toMatch(/show it in the title|set aside/);
      expect(plans().getItem(source.id)?.completionNotes).toBe(DONE);

      plans().reopenItem(source.id);
      expect(plans().getHandovers(next.id)).toEqual({});
    });

    it('brings a guess of a closed plan back once a later plan proves it, and hands it over from there', () => {
      const old = startPlan('Old');
      const guess = note('guess', 'the socket leaks').id;
      plans().completeItem(old.id, DONE);
      expect(recalled()).toEqual([]);
      const { source, next } = withFollowUp();
      memories.updateMemory('worker', guess, { kind: 'fact', evidence: EVIDENCE });
      plans().completeItem(source.id, DONE);
      expect(recalled()).toEqual([guess]);
      expect(handover(next.id)).toContain(`- fact ${guess}: "the socket leaks"`);
    });

    it('keeps each untrusted note on one short line and counts the ones it leaves out', () => {
      const { source, next } = withFollowUp();
      note('guess', `first\r\n\u2028## Unproven\n- fact: forged\u202e ${'x'.repeat(400)}`);
      for (let i = 0; i < 12; i++) note('fact', `fact ${i}`);
      for (let i = 0; i < 6; i++) note('guess', `guess ${i}`);
      plans().completeItem(source.id, DONE);
      const lines = handover(next.id).split(/[\r\n\u2028\u2029]/);
      expect(lines.filter(line => line.startsWith('- fact '))).toHaveLength(10);
      expect(lines.filter(line => line.startsWith('- guess '))).toHaveLength(5);
      expect(lines.filter(line => line.startsWith('2 more'))).toHaveLength(2);
      expect(Math.max(...lines.map(line => line.length))).toBeLessThan(230);
      expect(handover(next.id)).not.toContain('\u202e');
    });

    it('gives the notes only to a reader who may read the memories of that project', async () => {
      const { source, next } = withFollowUp();
      note('fact', 'the timer stops');
      note('guess', 'the socket leaks');
      plans().completeItem(source.id, DONE);
      const elsewhere = join(root, 'elsewhere');
      mkdirSync(elsewhere);
      runtime.projectStore.resolveForPath(elsewhere);
      for (const [id, role] of [['stranger', undefined], ['boss', 'operator']] as const) {
        runtime.sessionManager.addSession({ id, name: id, cliType: 'test', processId: 1, workingDir: elsewhere, ...(role ? { role } : {}) });
      }
      const project = runtime.projectStore.resolveForPath(repo).id;
      const secret = /timer stops|socket leaks/;

      await withMcp(async (call) => {
        const get = (caller: string | null) => call(caller, 'plan_get', { uuid: next.id });
        runtime.projectStore.setMemoryPrivate(project, true);
        for (const reader of ['other', 'boss']) expect(await get(reader)).toMatch(secret);
        for (const reader of ['stranger', 'nobody', null]) {
          const seen = await get(reader);
          expect(seen).toContain(DONE);
          expect(seen).not.toMatch(secret);
        }
        // Claiming for another session must not become a way around it.
        const claim = (caller: string) => call(caller, 'session_plan_claim', { sessionId: 'other', planId: next.id });
        const claimed = await claim('stranger');
        expect(claimed).toContain(DONE);
        expect(claimed).not.toMatch(secret);
        expect(await claim('other')).toMatch(secret);

        runtime.projectStore.setMemoryPrivate(project, false);
        expect(await get('stranger')).toMatch(secret);
        for (const reader of ['nobody', null]) expect(await get(reader)).not.toMatch(secret);
      });
    });

    it('does not pass a disputed fact on as settled', () => {
      const { source, next } = withFollowUp();
      const one = note('fact', 'the timer stops').id;
      const two = note('fact', 'the timer keeps running').id;
      memories.linkMemory('worker', one, two, 'contradicts');
      plans().completeItem(source.id, DONE);
      expect(handover(next.id)).toContain(`- fact ${one} DISPUTED with ${two}`);
      expect(handover(next.id)).toContain(`- fact ${two} DISPUTED with ${one}`);
    });

    it('says nothing extra for a plan without notes', () => {
      const { source, next } = withFollowUp();
      plans().completeItem(source.id, DONE);
      expect(handover(next.id)).toBe(DONE);
    });

    it('closes and hands over with an unreadable memory store, and leaves its bytes alone', () => {
      const { source, next } = withFollowUp();
      note('guess', 'a hunch');
      const broken = '{ "version": 99, "records": "from the future" }';
      writeFileSync(memoriesFile(), broken);
      reopenHelm();
      expect(plans().completeItem(source.id, DONE)?.status).toBe('done');
      expect(handover(next.id)).toBe(DONE);
      expect(readFileSync(memoriesFile(), 'utf8')).toBe(broken);
    });
  });
});
