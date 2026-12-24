/**
 * Memories from before note kinds: read as unchecked, asked about once, and
 * confirmed, corrected or marked wrong in one call. Real profile runtime and MCP
 * server on real files, so what a session is told and what is stored are tested.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot } from './helpers/temp-root.js';
import { ConfigLoader } from '../src/config/loader.js';
import { createProfileRuntime } from '../src/electron/profile-runtime-factory.js';
import { HelmControlService } from '../src/mcp/helm-control-service.js';
import { LocalhostMcpServer } from '../src/mcp/localhost-mcp-server.js';
import { mintSessionAuthToken } from '../src/mcp/session-auth.js';
import { PtyManager } from '../src/session/pty-manager.js';

const EVIDENCE = { quote: '3 of 3 runs passed', source: 'bench log' };
const WHY = 'the setting is gone since the rewrite';

describe('unchecked notes', () => {
  let root: string;
  let runtime: ReturnType<typeof createProfileRuntime>;
  let server: LocalhostMcpServer;
  let projects: { home: string; away: string };

  const start = async () => {
    const configDir = join(root, 'profile');
    const globalConfigDir = join(root, 'global');
    for (const dir of [configDir, globalConfigDir, join(root, 'home'), join(root, 'away')]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(globalConfigDir, 'settings.yaml'), '{}\n');
    writeFileSync(join(configDir, 'cli-types.yaml'), 'test:\n  name: Test\n  displayName: Test\n');
    runtime = createProfileRuntime({
      userProfileId: 'A', configDir, ptyManager: new PtyManager(),
      configLoader: new ConfigLoader({ userProfileId: 'A', profileConfigDir: configDir, globalConfigDir }),
    });
    const project = (dir: string) => runtime.projectStore.resolveForPath(join(root, dir)).id;
    projects = { home: project('home'), away: project('away') };
    runtime.projectStore.save();
    for (const [id, dir] of [['worker', 'home'], ['other', 'home'], ['stranger', 'away']]) {
      if (!runtime.sessionManager.getSession(id)) {
        runtime.sessionManager.addSession({ id, name: id, cliType: 'test', processId: 1, workingDir: join(root, dir) });
      }
    }
    const service = new HelmControlService(
      runtime.planManager, runtime.sessionManager, {} as never, runtime.configLoader, runtime.planAttachmentManager, undefined, runtime.projectStore,
    );
    service.setMemoryManager(runtime.memoryManager, runtime.memoryAttachmentManager, runtime.artifactTempRegistry, runtime.notePool);
    server = new LocalhostMcpServer(service, { token: 'secret-token', port: 0 });
    await server.start();
  };
  const stop = async () => {
    await server.close();
    runtime.dispose();
  };
  const restart = async () => { await stop(); await start(); };

  const call = async (caller: string, name: string, args: Record<string, unknown>): Promise<any> => {
    const response = await fetch(`http://127.0.0.1:${server.getAddress()!.port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mintSessionAuthToken('secret-token', caller, caller)}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = await response.json() as any;
    if (body.error || body.result.isError) throw new Error(JSON.stringify(body));
    return body.result.structuredContent ?? JSON.parse(body.result.content[0].text);
  };
  const stored = () => (JSON.parse(readFileSync(runtime.paths.memoriesFile, 'utf8')) as { records: any[] }).records;
  const storedNote = (id: string) => stored().find((record) => record.id === id);
  /** A store as an older Helm left it. */
  const writeOldStore = async (...records: Array<Record<string, unknown>>) => {
    await server.close();
    runtime.dispose();
    writeFileSync(runtime.paths.memoriesFile, JSON.stringify({
      version: 2,
      records: records.map((record) => ({
        sessionId: 'long-gone', projectId: projects.home, tldr: `lantern ${record.id}`, content: `lantern text of ${record.id}`,
        createdAt: 1, updatedAt: 2, attachments: [], ...record,
      })),
      edges: [{ fromId: 'linked', toId: 'old' }].filter((edge) => records.some((record) => record.id === edge.fromId)),
    }));
    await start();
  };
  const settleAsked = async (caller: string, id: string) => 'settle' in await call(caller, 'memory_get', { id });
  const hitIds = async (query: Record<string, unknown>) =>
    (await call('other', 'memory_search', query)).hits.map((hit: { id: string }) => hit.id).sort();

  beforeEach(async () => {
    root = makeTempRoot('helm-unchecked-');
    await start();
  });
  afterEach(async () => {
    await stop();
    rmSync(root, { recursive: true, force: true });
  });

  it('asks a session once, at its first read, also across a restart', async () => {
    await writeOldStore({ id: 'old' });
    expect((await call('worker', 'memory_search', { query: 'lantern' })).hits[0]).toMatchObject({ id: 'old', kind: 'unchecked' });
    const first = await call('worker', 'memory_get', { id: 'old' });
    expect(first.settle).toMatch(/only if it matters.*evidence.*wrong/is);
    expect(first.settle.length).toBeLessThan(300);
    expect(await settleAsked('worker', 'old')).toBe(false);
    await restart();
    expect(await settleAsked('worker', 'old')).toBe(false);
    expect(await settleAsked('other', 'old')).toBe(true);
  });

  it('does not ask who can not settle it, or about what is no claim', async () => {
    await writeOldStore(
      { id: 'mine', sessionId: 'worker' }, { id: 'foreign', projectId: projects.away }, { id: 'run', agentRun: true },
      { id: 'overview', summary: true }, { id: 'watch', tldr: '[RING-ME] when it is done' },
      { id: 'guess', kind: 'guess' }, { id: 'wrong', wrong: { reason: WHY, at: 5 } },
    );
    for (const id of ['mine', 'foreign', 'run', 'overview', 'watch', 'guess', 'wrong']) {
      expect([id, await settleAsked('worker', id)]).toEqual([id, false]);
    }
  });

  it('is confirmed only with evidence, and records the plan that did', async () => {
    await writeOldStore({ id: 'old' });
    const plan = runtime.planManager.create(join(root, 'home'), 'Check it', '');
    runtime.planManager.setState(plan.id, 'coding');
    runtime.planManager.claimPlan(plan.id, 'worker');
    runtime.sessionManager.updateSession('worker', { currentPlanId: plan.id });
    await expect(call('worker', 'memory_update', { id: 'old', kind: 'fact' })).rejects.toThrow(/evidence/);
    await call('worker', 'memory_update', { id: 'old', kind: 'fact', evidence: EVIDENCE });
    expect(storedNote('old')).toMatchObject({ kind: 'fact', verifiedByPlanId: plan.id, verifiedBySessionId: 'worker', sessionId: 'long-gone' });
  });

  it('hides a wrong note from recall, keeps it with reason and author, and brings it back unchanged', async () => {
    await writeOldStore({ id: 'old', planId: 'plan-x', fromTheFuture: { keep: 1 } }, { id: 'linked', alsoUnknown: 7 });
    const before = stored();
    await call('worker', 'memory_update', { id: 'old', wrong: ` ${WHY} ` });
    await restart();

    expect(await hitIds({ query: 'lantern' })).toEqual(['linked']);
    expect(await hitIds({ query: 'lantern', regex: true })).toEqual(['linked']);
    const listed = runtime.memoryManager.listRecordsForSession('other');
    expect(listed.map((record) => record.id)).toEqual(['linked']);
    expect(runtime.memoryManager.listRecordsForSession('other', { planId: 'plan-x' })).toEqual([]);
    const created = await call('other', 'memory_create', { tldr: 'lantern again', content: 'lantern text of old' });
    expect(created.similar.map((hit: { id: string }) => hit.id)).toEqual(['linked']);
    await call('other', 'memory_delete', { id: created.id });
    const neighbours = (await call('other', 'memory_get', { id: 'linked' })).entries.filter((entry: { record?: unknown }) => entry.record);
    expect(neighbours).toHaveLength(1);

    expect((await call('other', 'memory_get', { id: 'old' })).entries[0].record)
      .toMatchObject({ content: 'lantern text of old', wrong: { reason: WHY, sessionId: 'worker' } });
    expect((await call('other', 'memory_export', { format: 'markdown' })).content).toContain('Marked wrong');
    expect(runtime.memoryManager.forestForSession('other').edges).toEqual([{ fromId: 'linked', toId: 'old' }]);

    await call('other', 'memory_update', { id: 'old', wrong: '' });
    expect(await hitIds({ query: 'lantern' })).toEqual(['linked', 'old']);
    const withoutReads = (records: any[]) => records.map(({ lastAccessedAt, recallSessionCount, recallSessionIds, lastRecallSessionId, ...rest }) => rest);
    expect(withoutReads(stored())).toEqual(before);
  });

  it('never lifts the mark silently, and takes it only for an unchecked note', async () => {
    await writeOldStore({ id: 'old' }, { id: 'broken', kind: 'fact', evidence: 'junk' });
    const guess = await call('worker', 'memory_create', { kind: 'guess', tldr: 'a hunch', content: 'x' });
    for (const id of [guess.id, 'broken']) {
      await expect(call('worker', 'memory_update', { id, wrong: WHY })).rejects.toThrow(/Only an unchecked note/);
    }
    await expect(call('worker', 'memory_update', { id: 'old', wrong: WHY, content: 'new' })).rejects.toThrow(/on its own/);
    await call('worker', 'memory_update', { id: 'old', wrong: WHY });
    await expect(call('other', 'memory_update', { id: 'old', wrong: 'another reason' })).rejects.toThrow(/already/);
    await expect(call('other', 'memory_update', { id: 'old', content: 'new text' })).rejects.toThrow(/marked wrong/);
    await call('other', 'memory_update', { id: 'old', files: ['src/a.ts'] });
    expect(storedNote('old')).toMatchObject({ content: 'lantern text of old', wrong: { reason: WHY } });

    await call('other', 'memory_update', { id: 'old', kind: 'fact', content: 'new text', evidence: EVIDENCE });
    expect(storedNote('old')).toMatchObject({ kind: 'fact', content: 'new text' });
    expect(storedNote('old')).not.toHaveProperty('wrong');
  });

  it('is not the stranger\'s to mark, and an unreadable mark stays in the file', async () => {
    await writeOldStore({ id: 'old' }, { id: 'odd', wrong: 'from a newer Helm' });
    await expect(call('stranger', 'memory_update', { id: 'old', wrong: WHY })).rejects.toThrow(/not found/i);
    await call('worker', 'memory_update', { id: 'old', wrong: WHY });
    expect(await hitIds({ query: 'lantern' })).toEqual(['odd']);
    expect(storedNote('odd').wrong).toBe('from a newer Helm');
  });
});
