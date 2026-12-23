/**
 * MCP list tools return summaries; bodies and per-item detail come from the
 * matching *_get. Guards against list responses regrowing into tens of KB
 * (memory_list was ~81 KB, scheduler_list ~17 KB before this).
 *
 * The service is a plain fake returning full records, so the test exercises
 * the real dispatcher projection, not a reimplementation of it.
 */
import { describe, expect, it } from 'vitest';
import { callMcpTool, type McpToolDispatcherDeps } from '../src/mcp/tools/dispatcher.js';

const auth = { sessionId: 's1' };

function deps(service: Record<string, unknown>): McpToolDispatcherDeps {
  return { service } as unknown as McpToolDispatcherDeps;
}

async function first(service: Record<string, unknown>, tool: string, args: Record<string, unknown> = {}) {
  const result = await callMcpTool(deps(service), tool, args, auth) as Array<Record<string, unknown>>;
  return result[0]!;
}

describe('MCP list projections', () => {
  it('scheduler_list drops prompts and schedule internals, keeping what picks a task', async () => {
    const item = await first({
      listScheduledTasks: () => [{
        id: 't1', title: 'Nightly', dirPath: 'x:/repo', status: 'pending', enabled: false,
        nextRunAt: new Date(5), cliType: 'c1',
        initialPrompt: 'p'.repeat(400), description: 'd', planIds: ['a'],
        scheduledTime: new Date(1), intervalMs: 1000, cronExpression: '* * * * *', createdAt: 1,
      }],
    }, 'scheduler_list');
    expect(item).toMatchObject({ id: 't1', title: 'Nightly', dirPath: 'x:/repo', status: 'pending', enabled: false });
    for (const key of ['initialPrompt', 'description', 'planIds', 'cronExpression', 'intervalMs']) {
      expect(item).not.toHaveProperty(key);
    }
  });

  it('sequence_list drops mission but keeps member ids the phone lanes use', async () => {
    const item = await first({
      listPlanSequences: () => [{ id: 's1', title: 'Lane', missionStatement: 'm', memberPlanIds: ['a'], memberHumanIds: ['P-1'] }],
    }, 'sequence_list');
    expect(item).toMatchObject({ id: 's1', title: 'Lane', memberPlanIds: ['a'], memberHumanIds: ['P-1'] });
    expect(item).not.toHaveProperty('missionStatement');
  });

  it('project_list drops directories but keeps the hidden-picker flag for phone filtering', async () => {
    const item = await first({
      listProjects: () => [{ id: 'pr', name: 'Helm', canonicalPath: 'x:/repo', directories: [{ path: 'x:/repo' }], hiddenFromPicker: true }],
    }, 'project_list');
    expect(item).toMatchObject({ id: 'pr', name: 'Helm', canonicalPath: 'x:/repo', hiddenFromPicker: true });
    expect(item).not.toHaveProperty('directories');
  });
});
