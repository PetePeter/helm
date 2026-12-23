import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot } from './helpers/temp-root.js';
import { HelmControlService } from '../src/mcp/helm-control-service.js';
import { callMcpTool } from '../src/mcp/tools/dispatcher.js';
import { MemoryAttachmentManager } from '../src/session/memory-attachment-manager.js';
import { MemoryManager } from '../src/session/memory-manager.js';
import { NotePool } from '../src/session/plan-notes/note-pool.js';
import { ArtifactTempRegistry } from '../src/session/artifact-temp-registry.js';
import { unusedPlanAttachmentManager } from './helpers/plan-attachment-manager.js';

function makeService(
  manager: MemoryManager,
  attachments: MemoryAttachmentManager,
  tempRegistry?: ArtifactTempRegistry,
): HelmControlService {
  const service = new HelmControlService(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    unusedPlanAttachmentManager(),
  );
  service.setMemoryManager(manager, attachments, tempRegistry);
  return service;
}

function makeDispatcher(service: HelmControlService) {
  return {
    service,
    setPlanStateWithValidation: () => undefined,
    completePlanWithValidation: () => undefined,
  };
}

describe('MCP memory surface', () => {
  let root: string | undefined;

  afterEach(() => {
    if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
  });

  function setup() {
    root = makeTempRoot('helm-memory-mcp-');
    const attachments = new MemoryAttachmentManager(join(root, 'attachments'), join(root, 'temp'));
    const tempRegistry = new ArtifactTempRegistry();
    const ids = ['a', 'b', 'c'];
    const manager = new MemoryManager({
      attachmentManager: attachments,
      idFactory: () => ids.shift()!,
      resolveSessionProject: (sessionId) => ({ ideaProject: 'p-idea', ideaReader: 'p-idea', otherProject: 'p-other' }[sessionId] ?? null),
    });
    const service = makeService(manager, attachments, tempRegistry);
    return { manager, attachments, service, tempRegistry, deps: makeDispatcher(service) };
  }

  it('enforces authenticated ownership and forwards graphDepth through the dispatcher', async () => {
    const { service, deps } = setup();
    const first = await callMcpTool(deps, 'memory_create', { tldr: 'first', content: 'one' }, { sessionId: 's1' }) as { id: string };
    const second = await callMcpTool(deps, 'memory_create', { tldr: 'second', content: 'two' }, { sessionId: 's1' }) as { id: string };
    await callMcpTool(deps, 'memory_link', { fromId: first.id, toId: second.id }, { sessionId: 's1' });

    const traversal = await callMcpTool(
      deps,
      'memory_get',
      { id: first.id, graphDepth: 1 },
      { sessionId: 's1' },
    ) as { graphDepth: number; entries: Array<{ id: string }> };
    expect(traversal.graphDepth).toBe(1);
    expect(traversal.entries.map((entry) => entry.id)).toEqual([first.id, second.id]);

    await expect(callMcpTool(deps, 'memory_get', { id: first.id }, { sessionId: 's2' }))
      .rejects.toThrow(`Memory not found: ${first.id}`);
    await expect(callMcpTool(deps, 'memory_list', {}, {}))
      .rejects.toThrow('memory_list could not determine your session');
    expect(service.listMemorySummaries('s2')).toEqual([]);
  });

  it('memory_search answers the five best hits as id + tldr and counts the rest', async () => {
    root = makeTempRoot('helm-memory-mcp-');
    const attachments = new MemoryAttachmentManager(join(root, 'attachments'), join(root, 'temp'));
    let sequence = 0;
    const manager = new MemoryManager({ attachmentManager: attachments, idFactory: () => `m${++sequence}` });
    const deps = makeDispatcher(makeService(manager, attachments));
    for (let index = 0; index < 7; index += 1) {
      await callMcpTool(deps, 'memory_create', { tldr: `vite note ${index}`, content: 'a long body nobody asked for' }, { sessionId: 's1' });
    }

    const search = await callMcpTool(deps, 'memory_search', { query: 'vite' }, { sessionId: 's1' }) as {
      matched: number; hits: Array<{ id: string; tldr: string }>;
    };

    expect(search.matched).toBe(7);
    expect(search.hits).toHaveLength(5);
    expect(search.hits[0]).toMatchObject({ id: expect.any(String), tldr: expect.stringContaining('vite note') });
    expect(JSON.stringify(search)).not.toContain('nobody asked for');
  });

  it('adds attachments from an absolute source path and only exposes a safe temp copy on get', async () => {
    const { deps, tempRegistry } = setup();
    const memory = await callMcpTool(
      deps,
      'memory_create',
      { tldr: 'with file', content: 'body' },
      { sessionId: 's1' },
    ) as { id: string };
    const sourcePath = join(root!, 'source.bin');
    writeFileSync(sourcePath, Buffer.from('attachment bytes'));

    const attachment = await callMcpTool(
      deps,
      'memory_attachment_add',
      { memoryId: memory.id, filePath: sourcePath, filename: 'secret.bin', contentType: 'application/octet-stream' },
      { sessionId: 's1' },
    ) as { id: string; filename: string; sizeBytes: number };
    expect(attachment).toMatchObject({ filename: 'secret.bin', sizeBytes: 16 });
    expect(attachment).not.toHaveProperty('tempPath');

    const temp = await callMcpTool(
      deps,
      'memory_attachment_get',
      { memoryId: memory.id, attachmentId: attachment.id },
      { sessionId: 's1' },
    ) as { tempPath: string; attachment: { id: string } };
    expect(tempRegistry.pathsFor('s1')).toContain(temp.tempPath);
    expect(temp.attachment.id).toBe(attachment.id);
    expect(readFileSync(temp.tempPath, 'utf8')).toBe('attachment bytes');
    rmSync(temp.tempPath, { force: true });
  });

  it('still finds a dormant memory by search, and wakes it when it is read by id', async () => {
    const { deps } = setup();
    const call = (tool: string, args: Record<string, unknown>, sessionId: string) => callMcpTool(deps, tool, args, { sessionId });
    const memory = await call('memory_create', { tldr: 'charger baud rate', content: 'body' }, 'ideaProject') as { id: string };
    const search = async () => (await call('memory_search', { query: 'charger' }, 'ideaReader') as { hits: unknown[] }).hits;

    expect(await call('memory_set_dormant', { id: memory.id, dormant: true }, 'ideaProject')).toBe(true);
    expect(await call('memory_list', {}, 'ideaReader')).toEqual([]);
    expect(await search()).toEqual([expect.objectContaining({ id: memory.id, dormant: true })]);
    // Neither searching nor walking the graph is reading it.
    await expect(call('memory_graph', { rootId: memory.id }, 'ideaReader')).rejects.toThrow('Memory not found');
    expect(await call('memory_list', {}, 'ideaReader')).toEqual([]);
    // Another project may not wake it.
    await expect(call('memory_get', { id: memory.id }, 'otherProject')).rejects.toThrow('Memory not found');
    expect(await call('memory_list', {}, 'ideaReader')).toEqual([]);

    expect(await call('memory_get', { id: memory.id }, 'ideaReader')).toMatchObject({ entries: [{ id: memory.id }] });
    expect(await call('memory_list', {}, 'ideaReader')).toEqual([expect.objectContaining({ id: memory.id })]);
    expect((await search())[0]).not.toHaveProperty('dormant');
  });

  it('writes a note with its details and reads them back, leaving the quote to memory_get', async () => {
    const { deps } = setup();
    const call = (tool: string, args: Record<string, unknown>) => callMcpTool(deps, tool, args, { sessionId: 'ideaProject' });
    const evidence = { quote: 'QUOTE 3 of 3 runs', source: 'bench log' };
    const details = { scope: 'Windows', revisitWhen: 'after an upgrade', files: ['src/a.ts'] };
    const fact = await call('memory_create', {
      kind: 'fact', tldr: 'charger wakes the timer', content: 'x', evidence, ...details,
      verifiedBySessionId: 'someone-else', verifiedByPlanId: 'other-plan', planId: 'other-plan',
    }) as { id: string };
    expect(fact).toMatchObject({ kind: 'fact', evidence, ...details, verifiedBySessionId: 'ideaProject' });
    expect(JSON.stringify(fact)).not.toContain('other-plan');
    const plain = await call('memory_create', { tldr: 'charger note', content: 'y' }) as { id: string };
    expect(plain).toMatchObject({ kind: 'unchecked' });
    await call('memory_link', { fromId: plain.id, toId: fact.id });

    const list = await call('memory_list', {}) as unknown[];
    const { hits } = await call('memory_search', { query: 'charger' }) as { hits: unknown[] };
    for (const reply of [list, hits]) {
      expect(reply).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: fact.id, kind: 'fact', ...details, evidenceSource: 'bench log', verifiedBySessionId: 'ideaProject' }),
        expect.objectContaining({ id: plain.id, kind: 'unchecked' }),
      ]));
      expect(JSON.stringify(reply)).not.toContain('QUOTE');
    }
    expect(await call('memory_list', { kind: 'unchecked' })).toEqual([expect.objectContaining({ id: plain.id })]);
    expect(await call('memory_search', { query: 'charger', kind: 'fact' })).toMatchObject({ matched: 1, hits: [{ id: fact.id }] });

    expect(await call('memory_get', { id: fact.id })).toMatchObject({ entries: [{ record: { evidence, kind: 'fact' } }] });
    expect(await call('memory_get', { id: plain.id })).toMatchObject({
      entries: [{ record: { kind: 'unchecked', content: 'y' } }, { record: { id: fact.id, tldr: 'charger wakes the timer', kind: 'fact' } }],
    });
    expect(((await call('memory_export', { format: 'json', rootId: fact.id })) as { content: string }).content).toContain('QUOTE');
    expect(((await call('memory_export', { format: 'markdown', rootId: fact.id })) as { content: string }).content).toContain('QUOTE');

    expect(await call('memory_update', { id: fact.id, scope: '' })).not.toHaveProperty('scope');
    await expect(call('memory_update', { id: fact.id })).rejects.toThrow(/Provide/);
    await expect(call('memory_list', { planId: 'P-3004' })).rejects.toThrow(/plan_get_id/);
  });
});

describe('MCP note pool', () => {
  const EVIDENCE = { quote: 'no tick between 10:09 and 10:41', source: 'link.log' };
  const root = makeTempRoot('helm-note-pool-mcp-');
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function setup() {
    const membersOf = (planId: string) => (planId === 'plan' ? ['s1', 's2'] : []);
    const manager = new MemoryManager({
      resolveSessionProject: () => 'project',
      resolveSessionPlan: (id) => (membersOf('plan').includes(id) ? 'plan' : null),
      membersOfPlan: membersOf,
    });
    const service = new HelmControlService({} as any, {} as any, {} as any, {} as any, unusedPlanAttachmentManager());
    const attachments = new MemoryAttachmentManager(join(root, 'attachments'), join(root, 'temp'));
    service.setMemoryManager(manager, attachments, undefined, new NotePool(manager, membersOf, (id) => `Worker ${id}`));
    const call = (sessionId: string, tool: string, args: Record<string, unknown>) =>
      callMcpTool(makeDispatcher(service), tool, args, { sessionId }) as Promise<any>;
    return { manager, call };
  }

  it('takes, puts back and answers a question', async () => {
    const { call } = setup();
    const { id } = await call('s1', 'memory_create', { kind: 'question', tldr: 'why does it drop?', content: '' });
    expect(await call('s1', 'memory_take', { id })).toMatchObject({ taken: true, note: { id, kind: 'question' } });
    expect(await call('s2', 'memory_take', { id })).toMatchObject({ taken: false, holder: { name: 'Worker s1' }, free: [] });
    expect(await call('s2', 'memory_list', { kind: 'question' })).toMatchObject([{ id, taken: { name: 'Worker s1' } }]);
    await expect(call('s1', 'memory_release', { id })).rejects.toThrow(/tried.*answeredBy/);
    await call('s1', 'memory_release', { id, tried: 'longer timeout: no change' });
    expect(await call('s2', 'memory_take', { id })).toMatchObject({ taken: true, note: { tried: [{ text: 'longer timeout: no change' }] } });
    const fact = await call('s2', 'memory_create', { kind: 'fact', tldr: 'the timer stops', content: '', evidence: EVIDENCE });
    expect(await call('s2', 'memory_release', { id, answeredBy: fact.id })).toMatchObject({ answeredBy: fact.id });
    await expect(call('s1', 'memory_take', { id })).rejects.toThrow(/answered/);
  });

  it('gives no way to another session\'s guess before the caller has its own', async () => {
    const { manager, call } = setup();
    const guess = await call('s1', 'memory_create', { kind: 'guess', tldr: 'socket stays open', content: 'socket detail' });
    const fact = await call('s1', 'memory_create', { kind: 'fact', tldr: 'timer stops', content: '', evidence: EVIDENCE });
    await call('s1', 'memory_link', { fromId: fact.id, toId: guess.id });
    for (const [tool, args] of [
      ['memory_get', { id: guess.id }], ['memory_take', { id: guess.id }], ['memory_update', { id: guess.id, scope: 'x' }],
      ['memory_graph', { rootId: guess.id }], ['memory_export', { format: 'json', rootId: guess.id }],
      ['memory_set_dormant', { id: guess.id, dormant: true }], ['memory_delete', { id: guess.id }],
      ['memory_link', { fromId: fact.id, toId: guess.id }], ['memory_attachment_list', { memoryId: guess.id }],
    ] as const) {
      await expect(call('s2', tool, args), tool).rejects.toThrow(/Write your own first guess/);
    }
    for (const [tool, args] of [
      ['memory_list', {}], ['memory_search', { query: 'socket' }], ['memory_get', { id: fact.id }],
      ['memory_graph', { rootId: fact.id, graphDepth: 2 }], ['memory_export', { format: 'markdown', graphDepth: 1 }],
      ['memory_create', { kind: 'fact', tldr: 'socket timer', content: 'socket', evidence: EVIDENCE }],
    ] as const) {
      const answer = JSON.stringify(await call('s2', tool, args));
      expect(answer, tool).not.toContain('stays open');
      expect(answer, tool).not.toContain(guess.id);
    }
    expect(await call('outsider', 'memory_get', { id: guess.id })).toMatchObject({ entries: [{ id: guess.id }] });
    expect(manager.getRecord(guess.id)).not.toBeNull();
    await call('s2', 'memory_create', { kind: 'guess', tldr: 'router', content: '' });
    expect(JSON.stringify(await call('s2', 'memory_get', { id: guess.id }))).toContain('socket detail');
  });
});
