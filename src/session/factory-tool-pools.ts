/**
 * A factory's tool pools: per spawned role (sequence manager, worker, reviewer), the CLI types that
 * role may run, each with its own cap (0..n). The user sets them per factory; factory_spawn asks
 * which tool the next member of a role runs. A role with no pool is the spawner's choice.
 */
import { FACTORY_POOL_ROLES, type FactoryPoolTool, type FactoryToolPools } from '../types/factory.js';

/** Entries with a tool and a whole cap >= 0, one per tool (last wins); a blank prompt is dropped. */
function normalizePool(value: unknown): FactoryPoolTool[] {
  if (!Array.isArray(value)) return [];
  const byTool = new Map<string, FactoryPoolTool>();
  for (const entry of value) {
    const cliType = typeof entry?.cliType === 'string' ? entry.cliType.trim() : '';
    const max = entry?.max;
    const prompt = typeof entry?.prompt === 'string' ? entry.prompt.trim() : '';
    if (cliType && typeof max === 'number' && Number.isInteger(max) && max >= 0) byTool.set(cliType, { cliType, max, ...(prompt ? { prompt } : {}) });
  }
  return [...byTool.values()];
}

/** Known roles with a non-empty pool; undefined when no role has one. */
export function normalizeToolPools(value: unknown): FactoryToolPools | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const out: FactoryToolPools = {};
  for (const role of FACTORY_POOL_ROLES) {
    const pool = normalizePool((value as Record<string, unknown>)[role]);
    if (pool.length) out[role] = pool;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The tool the next member runs: the requested one when it is in the pool with room, else the first
 * with room. Throws when every tool is at its cap. `running` counts that role's live members per tool.
 */
export function pickPoolTool(role: string, pool: readonly FactoryPoolTool[], running: ReadonlyMap<string, number>, requested?: string): string {
  const hasRoom = (tool: FactoryPoolTool) => (running.get(tool.cliType) ?? 0) < tool.max;
  const wanted = requested ? pool.find(tool => tool.cliType === requested) : undefined;
  if (wanted && hasRoom(wanted)) return wanted.cliType;
  const free = pool.find(hasRoom);
  if (free) return free.cliType;
  const usage = pool.map(tool => `${tool.cliType} ${running.get(tool.cliType) ?? 0}/${tool.max}`).join(', ');
  throw new Error(`Every ${role} tool is at its cap (${usage}): wait for one to finish, or raise a cap in the factory's settings`);
}
