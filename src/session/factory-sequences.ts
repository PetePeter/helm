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

/**
 * The plans the board shows. A factory is made of its sequences: every plan in a
 * sequence that some member's plan belongs to (queued ones included). Plans with no
 * sequence and unrelated project plans never appear.
 */
export function selectFactoryPlans(members: readonly MemberNode[], plans: readonly PlanItem[]): PlanItem[] {
  const heldIds = new Set(heldPlanIds(members));
  const sequenceIds = new Set(plans.filter(plan => heldIds.has(plan.id)).map(plan => plan.sequenceId).filter((id): id is string => !!id));
  return plans.filter(plan => plan.status !== 'suggested' && !!plan.sequenceId && sequenceIds.has(plan.sequenceId));
}

/** The factory's sequences, and how many have every plan done. */
export function factorySequenceProgress(members: readonly MemberNode[], plans: readonly PlanItem[]): { done: number; total: number } {
  const bySequence = new Map<string, boolean>();
  for (const plan of selectFactoryPlans(members, plans)) {
    const id = plan.sequenceId as string;
    bySequence.set(id, (bySequence.get(id) ?? true) && plan.status === 'done');
  }
  return { done: [...bySequence.values()].filter(Boolean).length, total: bySequence.size };
}
