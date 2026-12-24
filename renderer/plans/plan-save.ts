/**
 * Saving from the plan editor, shared by the planner and the chip bar.
 *
 * An edit holds only the fields the user changed. Workers move and rewrite
 * plans while the editor is open, so writing back an untouched field would
 * undo their work.
 */
import { isSettablePlanStatus, type PlanItem, type PlanSize, type PlanStatus, type PlanType } from '../../src/types/plan.js';
import { plansClient } from '../ipc/clients.js';

export interface PlanEdits {
  title?: string;
  description?: string;
  type?: PlanType;
  size?: PlanSize;
  status?: PlanStatus;
  stateInfo?: string;
}

/** Why a save (or part of it) was refused; undefined when everything was saved. */
export type PlanSaveError = string | undefined;

export const PLAN_GONE = 'This plan was archived or deleted, so it cannot be saved. Copy the text you want to keep before you cancel.';
const FINISHED = 'This plan is already done, so its state can no longer be changed here.';

export async function savePlanEdits(
  planId: string,
  edits: PlanEdits,
  /** An opener's own rule for a state change; returns why it is refused. */
  refuseStatus?: (item: PlanItem, next: PlanStatus) => PlanSaveError,
): Promise<PlanSaveError> {
  const { status, stateInfo, ...fields } = edits;
  if (Object.keys(fields).length > 0 && await plansClient.planUpdate(planId, fields) === null) return PLAN_GONE;
  if (status === undefined && stateInfo === undefined) return undefined;

  // The state as it is now, not as it was when the editor opened.
  const item = await plansClient.planGetItem(planId) as PlanItem | null;
  if (!item || item.archivedAt) return PLAN_GONE;
  if (item.status === 'done') return FINISHED;

  const next = status ?? item.status;
  const refused = status !== undefined && status !== item.status ? refuseStatus?.(item, status) : undefined;
  if (refused) return refused;
  if (next === 'done') {
    if (item.status !== 'coding' && item.status !== 'review') return 'Only coding or review plans can be marked done';
    return await plansClient.planComplete(planId, stateInfo) === null ? 'Could not mark the plan done' : undefined;
  }
  if (!isSettablePlanStatus(next)) return 'Accept the suggestion before changing its state';
  return await plansClient.planSetState(planId, next, stateInfo) === null ? 'Could not change the state' : undefined;
}
