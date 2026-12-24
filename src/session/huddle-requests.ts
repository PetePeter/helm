/**
 * A worker's request for a huddle (docs/software-factory.md, "Asking for a huddle"). It starts nothing:
 * it waits on the factory until the worker's manager adds the workers or declines, or until nobody
 * needs it any more. What there is to find out is not kept here but as notes in the plan's notebook.
 */
import type { Factory, FactoryHuddleRequest } from '../types/factory.js';
import type { PlanItem } from '../types/plan.js';
import type { SessionInfo } from '../types/session.js';
import { logger } from '../utils/logger.js';
import type { FactoryManager } from './factory-manager.js';
import { isRecord } from './persistence-utils.js';
import { HUDDLE_MAX_WORKERS, planHuddle } from './plan-huddle.js';
import type { PlanManager } from './plan-manager.js';
import { normalizePlanClaims } from './plan-persistence.js';
import { FACTORY_MANAGER_ROLE_ID } from './role-manager.js';

const WHY_MAX = 1_000;
const QUESTIONS_MAX = 10;
const QUESTION_MAX = 300;

/** The only grounds a manager may decline on, and how the worker reads them. */
const DECLINE_GROUNDS = {
  limits: 'the worker limits do not allow it',
  quota: 'the quota does not allow it',
  'same-files': 'the parts would edit the same files',
} as const;
export type HuddleDeclineGround = keyof typeof DECLINE_GROUNDS;
export const HUDDLE_DECLINE_GROUNDS = Object.keys(DECLINE_GROUNDS) as HuddleDeclineGround[];

export interface HuddleRequestInput {
  why: string;
  /** How many more workers. */
  workers: number;
  questions: string[];
}

export interface HuddleRequestsDeps {
  factories: () => FactoryManager | null;
  planManager: PlanManager;
  getSession: (sessionId: string) => SessionInfo | null | undefined;
  isWorker: (session: SessionInfo) => boolean;
  /** Write one open question into the notebook of the session's plan; returns the note's id. */
  addQuestion: (sessionId: string, question: string) => string;
  message: (toSessionId: string, from: SessionInfo, text: string) => Promise<unknown>;
  now?: () => number;
}

export class HuddleRequests {
  private sweepQueued = false;

  constructor(private readonly deps: HuddleRequestsDeps) {}

  async ask(callerId: string | undefined, input: HuddleRequestInput): Promise<{ ok: true; plan: string; noteIds: string[]; managerTold: boolean; detail: string }> {
    const caller = callerId ? this.deps.getSession(callerId) : null;
    if (!caller?.factoryId || !this.deps.isWorker(caller)) throw new Error('factory_huddle_request is for a factory worker. A manager adds a worker itself: factory_spawn with joinHuddle true.');
    if (caller.factoryLeadBranch) throw new Error('You joined this huddle yourself: only its lead asks for more workers. Tell your parent what you need.');
    const plan = this.deps.planManager.claimedPlanFor(caller.id);
    if (!plan) throw new Error('You have no plan at work to ask help for: claim yours with session_plan_claim first.');
    const planName = plan.humanId ?? plan.id;
    const factory = this.factories().mustGet(caller.factoryId);
    if (factory.huddleRequests?.some(open => open.planId === plan.id)) {
      throw new Error(`You already asked for a huddle on ${planName}, and your manager has the request. Add more questions to the notebook with memory_create (kind "question"), and keep working.`);
    }
    const { why, questions } = cleanInput(input);
    const onPlan = planHuddle(plan, this.deps.getSession).members.filter(this.deps.isWorker).length;
    const free = HUDDLE_MAX_WORKERS - Math.max(1, onPlan);
    if (free < 1) throw new Error(`${planName} already has ${onPlan} of ${HUDDLE_MAX_WORKERS} workers.`);
    if (!Number.isInteger(input.workers) || input.workers < 1 || input.workers > free) throw new Error(`workers must be a whole number from 1 to ${free}: a plan takes ${HUDDLE_MAX_WORKERS} workers, so ${planName} has room for ${free} more.`);

    // Everything is checked by now, so a refused request leaves no notes behind.
    const noteIds = questions.map(question => this.deps.addQuestion(caller.id, question));
    this.write(factory.id, open => [...open, { planId: plan.id, plan: planName, sessionId: caller.id, workers: input.workers, why, noteIds, at: (this.deps.now ?? Date.now)() }]);

    const managerTold = await this.tell(this.managerOf(caller), caller, requestText(caller, plan, planName, input.workers, why, questions.map((text, index) => ({ text, noteId: noteIds[index]! }))));
    return {
      ok: true, plan: planName, noteIds, managerTold,
      detail: managerTold
        ? 'Your manager has the request. Keep working: the others appear in the plan\'s notebook when they join, or your manager tells you why not.'
        : 'Your manager could not be reached. The request waits in factory_status, where it will see it. Keep working.',
    };
  }

  async decline(callerId: string | undefined, input: { planId: string; because: HuddleDeclineGround; detail: string }): Promise<{ ok: true; workerTold: boolean }> {
    const caller = callerId ? this.deps.getSession(callerId) : null;
    const factory = caller?.factoryId ? this.factories().get(caller.factoryId) : null;
    if (!caller || !factory || this.deps.isWorker(caller)) throw new Error('factory_huddle_decline is for the manager of the worker that asked.');
    const detail = input.detail.trim();
    if (!detail) throw new Error('detail is required: the worker has to know why.');
    const request = factory.huddleRequests?.find(open => open.planId === input.planId || open.plan === input.planId);
    if (!request) throw new Error(`There is no open huddle request for ${input.planId}: it was answered, or its plan or worker is gone.`);
    const worker = this.deps.getSession(request.sessionId);
    if (caller.factoryRoleId !== FACTORY_MANAGER_ROLE_ID && (!worker || this.managerOf(worker)?.id !== caller.id)) {
      throw new Error(`Only the manager of the worker that asked can decline the huddle on ${request.plan}.`);
    }
    this.write(factory.id, open => open.filter(entry => entry.planId !== request.planId));
    const workerTold = await this.tell(worker, caller, `No huddle on ${request.plan}: ${DECLINE_GROUNDS[input.because]}. ${detail}\nYour questions stay in the notebook. Carry on alone.`);
    return { ok: true, workerTold };
  }

  /** One more worker joined: the request waits on for the others it asked for, and ends with the last. */
  joined(factoryId: string, planId: string): void {
    const request = this.factories().get(factoryId)?.huddleRequests?.find(open => open.planId === planId);
    if (!request) return;
    // The request ends, but who asked and why stays with the plan for as long as the huddle lasts.
    this.deps.planManager.setHuddle(planId, { askedBy: request.sessionId, name: this.deps.getSession(request.sessionId)?.name ?? request.sessionId, why: request.why, at: request.at });
    this.write(factoryId, open => open
      .map(entry => entry.planId === planId ? { ...entry, workers: entry.workers - 1 } : entry)
      .filter(entry => entry.workers > 0));
  }

  /**
   * Drop the requests nobody needs any more, once the current change has run to its end: a CLI switch
   * moves the worker's claim first and its request after it, in one go.
   */
  queueSweep(): void {
    if (this.sweepQueued) return;
    this.sweepQueued = true;
    queueMicrotask(() => {
      this.sweepQueued = false;
      try { this.sweep(); }
      catch (error) { logger.warn(`[Factory] Could not end finished huddle requests: ${error}`); }
    });
  }

  private sweep(): void {
    for (const factory of this.deps.factories()?.list() ?? []) {
      if (factory.huddleRequests?.some(entry => !this.stillWanted(entry))) this.write(factory.id, open => open.filter(entry => this.stillWanted(entry)));
    }
  }

  /** Claims tell: they are saved, so they hold before the sessions are back after a restart, and a session that goes drops its own. */
  private stillWanted(request: FactoryHuddleRequest): boolean {
    const plan = this.deps.planManager.getItem(request.planId);
    return !!plan && plan.status !== 'done' && !plan.archivedAt
      && (normalizePlanClaims(plan).sessionClaims ?? []).some(claim => claim.sessionId === request.sessionId);
  }

  private managerOf(worker: SessionInfo): SessionInfo | undefined {
    return [worker.reportsTo, worker.createdBySessionId]
      .map(id => id ? this.deps.getSession(id) : null)
      .find((session): session is SessionInfo => !!session && session.factoryId === worker.factoryId);
  }

  private async tell(to: SessionInfo | null | undefined, from: SessionInfo, text: string): Promise<boolean> {
    if (!to) return false;
    try {
      await this.deps.message(to.id, from, text);
      return true;
    } catch (error) {
      logger.warn(`[Factory] Could not pass a huddle message from ${from.name} to ${to.name}: ${error}`);
      return false;
    }
  }

  private write(factoryId: string, change: (open: FactoryHuddleRequest[]) => FactoryHuddleRequest[]): void {
    this.factories().setHuddleRequests(factoryId, change(this.factories().mustGet(factoryId).huddleRequests ?? []));
  }

  private factories(): FactoryManager {
    const factories = this.deps.factories();
    if (!factories) throw new Error('Factories are not available');
    return factories;
  }
}

function cleanInput(input: HuddleRequestInput): { why: string; questions: string[] } {
  const why = input.why.trim();
  if (!why || why.length > WHY_MAX) throw new Error(`why must be 1 to ${WHY_MAX} characters.`);
  const questions = input.questions.map(question => question.trim());
  if (questions.length < 1 || questions.length > QUESTIONS_MAX || questions.some(question => !question || question.length > QUESTION_MAX)) {
    throw new Error(`questions must hold 1 to ${QUESTIONS_MAX} open questions or parts, each 1 to ${QUESTION_MAX} characters.`);
  }
  return { why, questions };
}

function requestText(worker: SessionInfo, plan: PlanItem, planName: string, workers: number, why: string, questions: ReadonlyArray<{ text: string; noteId: string }>): string {
  return [
    `"${worker.name}" asks for a huddle on ${planName} "${plan.title}": ${workers} more worker${workers === 1 ? '' : 's'}.`,
    `Why: ${why}`,
    'To find out (in the plan\'s notebook):',
    ...questions.map(({ text, noteId }) => `- ${text} (note ${noteId})`),
    `Start each one with factory_spawn (roleId worker, planId ${planName}, joinHuddle true). To investigate, that is all. To write a part of the plan, add part (what, and its files) and partNoteId (the note above that it answers). No free slot? Leave it: the request waits in factory_status until you do.`,
    `Decline only for limits, quota, or parts that edit the same files: factory_huddle_decline (planId ${planName}). The worker keeps working meanwhile.`,
  ].join('\n');
}

/** What factory_status shows of the open requests; absent when there are none. */
export function huddleRequestNodes(factory: Factory, nameOf: (sessionId: string) => string | undefined): { huddleRequests?: Array<FactoryHuddleRequest & { askedBy: string }> } {
  if (!factory.huddleRequests?.length) return {};
  return { huddleRequests: factory.huddleRequests.map(request => ({ ...structuredClone(request), askedBy: nameOf(request.sessionId) ?? request.sessionId })) };
}

export function isHuddleRequest(value: unknown): boolean {
  return isRecord(value) && typeof value.planId === 'string' && typeof value.plan === 'string' && typeof value.sessionId === 'string'
    && Number.isInteger(value.workers) && (value.workers as number) > 0 && typeof value.why === 'string' && typeof value.at === 'number'
    && Array.isArray(value.noteIds) && value.noteIds.every(id => typeof id === 'string');
}
