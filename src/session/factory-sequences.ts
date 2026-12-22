/**
 * Which sequences make up a factory, and how far along they are. One rule shared by the
 * desktop board (renderer/factory/factory-board.ts) and the phone's factory_summary, so the
 * two can never disagree on a factory's progress. Pure.
 */
import type { MemberNode } from '../types/factory.js';
import type { PlanItem } from '../types/plan.js';

/** Every member in the tree regardless of collapse state. */
export function allMembers(members: readonly MemberNode[]): MemberNode[] {
  return members.flatMap(member => [member, ...allMembers(member.children)]);
}

/** Plan ids the factory's members hold: what the plans store must mirror for the board. */
export function heldPlanIds(members: readonly MemberNode[]): string[] {
  return [...new Set(allMembers(members).map(m => m.planId).filter((id): id is string => !!id))];
}

/** What decides a factory's sequences: the ones it was handed (persisted) and the ones its live members work in. */
export interface FactorySequenceSource {
  sequenceIds?: readonly string[];
  members: readonly MemberNode[];
}

/**
 * The factory's sequence ids: its persisted list (factory_add_sequence, factory_spawn) plus the
 * sequence of every plan a live member holds. The list keeps a sequence counted after its members close.
 */
export function factorySequenceIds(factory: FactorySequenceSource, plans: readonly PlanItem[]): Set<string> {
  const heldIds = new Set(heldPlanIds(factory.members));
  const held = plans.filter(plan => heldIds.has(plan.id)).map(plan => plan.sequenceId).filter((id): id is string => !!id);
  return new Set([...(factory.sequenceIds ?? []), ...held]);
}

/**
 * The plans the board shows. A factory is made of its sequences: every plan in one of
 * them (queued ones included). Plans with no sequence and unrelated project plans never appear.
 */
export function selectFactoryPlans(factory: FactorySequenceSource, plans: readonly PlanItem[]): PlanItem[] {
  const sequenceIds = factorySequenceIds(factory, plans);
  return plans.filter(plan => (!plan.archivedAt || plan.status === 'done')
    && plan.status !== 'suggested' && !!plan.sequenceId && sequenceIds.has(plan.sequenceId));
}

/** The factory's sequences, and how many have every plan done. A listed sequence with no plans yet counts as open. */
export function factorySequenceProgress(factory: FactorySequenceSource, plans: readonly PlanItem[]): { done: number; total: number } {
  const bySequence = new Map<string, boolean>([...factorySequenceIds(factory, plans)].map(id => [id, false]));
  const seen = new Set<string>();
  for (const plan of selectFactoryPlans(factory, plans)) {
    const id = plan.sequenceId as string;
    bySequence.set(id, (seen.has(id) ? bySequence.get(id)! : true) && plan.status === 'done');
    seen.add(id);
  }
  return { done: [...bySequence.values()].filter(Boolean).length, total: bySequence.size };
}

/** Per sequence of the factory: its plans done / total (the phone's per-sequence progress bar). Insertion order. */
export function factorySequencePlanCounts(factory: FactorySequenceSource, plans: readonly PlanItem[]): Map<string, { done: number; total: number }> {
  const counts = new Map([...factorySequenceIds(factory, plans)].map(id => [id, { done: 0, total: 0 }]));
  for (const plan of selectFactoryPlans(factory, plans)) {
    const count = counts.get(plan.sequenceId as string)!;
    count.total += 1;
    if (plan.status === 'done') count.done += 1;
  }
  return counts;
}
