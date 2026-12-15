/**
 * Loads the plans and sequences the Factory board shows, through the existing
 * `plans` preload domain. Plans are stored per directory, so the members' held
 * plans name the directories to read; `selectFactoryPlans` then keeps only the
 * factory's sequences. Tests pass a fake bridge.
 */

import type { MemberNode } from '../../src/types/factory.js';
import type { PlanItem, PlanSequence } from '../../src/types/plan.js';
import { plansClient } from '../ipc/clients.js';
import { allMembers } from './factory-tree.js';
import { selectFactoryPlans } from './factory-board.js';

export interface FactoryPlansBridge {
  planGetItem(id: string): Promise<PlanItem | null | undefined>;
  planList(dirPath: string): Promise<PlanItem[]>;
  planSequenceList(dirPath: string): Promise<PlanSequence[]>;
}

export interface FactoryPlans {
  plans: PlanItem[];
  sequences: PlanSequence[];
  /** Directories read, so a `plan:changed` for one of them triggers a reload. */
  dirs: string[];
}

let defaultBridge = plansClient as unknown as FactoryPlansBridge;

/** Swap the plan seam. Tests use a fake bridge here; production never calls it. */
export function setFactoryPlansBridge(next: FactoryPlansBridge): void {
  defaultBridge = next;
}

export async function loadFactoryPlans(members: readonly MemberNode[], bridge: FactoryPlansBridge = defaultBridge): Promise<FactoryPlans> {
  const ids = [...new Set(allMembers(members).map(m => m.planId).filter((id): id is string => !!id))];
  const held = (await Promise.all(ids.map(id => bridge.planGetItem(id).catch(() => null))))
    .filter((plan): plan is PlanItem => !!plan);
  const dirs = [...new Set(held.map(plan => plan.dirPath))];
  const perDir = await Promise.all(dirs.map(async dir => {
    const [plans, sequences] = await Promise.all([bridge.planList(dir), bridge.planSequenceList(dir)]);
    return { plans, sequences };
  }));
  const plans = selectFactoryPlans(members, held, perDir.flatMap(d => d.plans));
  const used = new Set(plans.map(p => p.sequenceId));
  const sequences = perDir.flatMap(d => d.sequences).filter(seq => used.has(seq.id));
  return { plans, sequences, dirs };
}
