import type { PlanManager } from './plan-manager.js';
import type { PlanItem, PlanSize, PlanType } from '../types/plan.js';

export interface CreateSuggestedPlanInput {
  dirPath: string;
  title: string;
  description: string;
  type?: PlanType;
  size?: PlanSize;
}

/** The rules for creating a suggestion and for the user's decision on it. */
export class SuggestedPlanService {
  constructor(private readonly plans: PlanManager) {}

  createSuggested(input: CreateSuggestedPlanInput): PlanItem {
    return this.plans.createSuggested(input.dirPath, input.title, input.description, input.type, input.size);
  }

  accept(planId: string): { ok: true } {
    const plan = this.plans.getItem(planId);
    if (!plan) throw new Error(`Suggested plan not found: ${planId}`);
    if (plan.archivedAt) throw new Error(`Suggested plan ${planId} is archived`);
    if (plan.status !== 'suggested') throw new Error(`Plan ${planId} is not a suggested plan`);
    if (!this.plans.acceptSuggested(planId)) throw new Error(`Plan ${planId} could not be accepted`);
    return { ok: true };
  }

  reject(planId: string, rejectionReason?: string): { ok: true; deleted: boolean } {
    const plan = this.plans.getItem(planId);
    if (!plan) {
      return { ok: true, deleted: false };
    }
    if (plan.status !== 'suggested') {
      throw new Error(`Plan ${planId} is not a suggested plan`);
    }
    if (plan.rejectedAt && plan.archivedAt) return { ok: true, deleted: false };
    const rejected = this.plans.rejectSuggested(planId, rejectionReason);
    if (!rejected) throw new Error(`Plan ${planId} could not be rejected`);
    return { ok: true, deleted: true };
  }
}
