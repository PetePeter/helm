/**
 * Append-only JSONL log of plan status changes (`plan-history.jsonl`): the
 * only record of how long a plan sat in each state, which the Factory stats
 * tab derives cycle time, stage time and review bounces from. A torn or
 * hand-edited line costs only itself.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from '../utils/logger.js';
import { isRecord } from './persistence-utils.js';
import { isPlanStatus, type PlanTransition } from '../types/plan.js';

const FILE = 'plan-history.jsonl';

function isPlanTransition(v: unknown): v is PlanTransition {
  return isRecord(v)
    && typeof v.planId === 'string'
    && typeof v.dirPath === 'string'
    && (v.from === null || isPlanStatus(v.from))
    && isPlanStatus(v.to)
    && typeof v.at === 'number';
}

export class PlanHistory {
  constructor(private readonly dir: string) {}

  append(transition: PlanTransition): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(join(this.dir, FILE), JSON.stringify(transition) + '\n', 'utf8');
    } catch (err) {
      logger.error(`[PlanHistory] Failed to append transition: ${err}`);
    }
  }

  loadAll(): PlanTransition[] {
    const file = join(this.dir, FILE);
    if (!existsSync(file)) return [];
    const out: PlanTransition[] = [];
    try {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const rec: unknown = JSON.parse(line);
          if (isPlanTransition(rec)) out.push(rec);
        } catch {
          // Skip the bad line, keep the rest.
        }
      }
    } catch (err) {
      logger.error(`[PlanHistory] Failed to read ${file}: ${err}`);
    }
    return out;
  }
}
