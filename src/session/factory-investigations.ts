/**
 * An investigator: extra brains a worker calls in for one hard question (docs/software-factory.md,
 * "Investigators"). It stands in the worker's own worktree, reads and runs, and changes nothing; the worker
 * keeps the lead and writes the fix. Who may run is the user's choice alone: the factory's investigator pool.
 * An investigation is the live session itself, a child of its worker, so nothing else is stored about it.
 */
import type { Factory } from '../types/factory.js';
import type { PlanItem } from '../types/plan.js';
import type { SessionInfo } from '../types/session.js';
import { logger } from '../utils/logger.js';
import type { Notebook } from './plan-notes/part-note.js';
import { INVESTIGATOR_ROLE_ID } from './role-manager.js';

const TEXT_MAX = 4_000;
const NOTE_TITLE_MAX = 200;

export interface InvestigateInput {
  question: string;
  /** What the worker already tried, so that it is not done again. */
  tried: string;
  /** Join the plan's conversation and stay until the worker can go on, instead of one answer. */
  huddle?: boolean;
  /** For a manager: the worker to help. A worker always asks for itself. */
  worker?: string;
}

export interface InvestigationsDeps {
  sessions: () => SessionInfo[];
  getSession: (sessionId: string) => SessionInfo | null | undefined;
  notebook: () => Notebook | null;
  message: (toSessionId: string, from: SessionInfo | null, text: string) => Promise<unknown>;
  close: (sessionId: string) => void;
}

export const isInvestigator = (session: Pick<SessionInfo, 'factoryRoleId'>): boolean => session.factoryRoleId === INVESTIGATOR_ROLE_ID;

/** May this factory start one: the user listed a tool for it. Without that nothing is started, whoever asks. */
export const hasInvestigators = (factory: Pick<Factory, 'toolPools'>): boolean =>
  (factory.toolPools?.[INVESTIGATOR_ROLE_ID] ?? []).some(tool => tool.max > 0);

export function cleanText(name: string, value: string): string {
  const text = value.trim();
  if (!text || text.length > TEXT_MAX) throw new Error(`${name} must be 1 to ${TEXT_MAX} characters.`);
  return text;
}

export function investigatorPrompt(worker: SessionInfo, plan: PlanItem, input: { question: string; tried: string; huddle: boolean }): string {
  return [
    `"${worker.name}" (${worker.id}) is stuck on plan ${plan.humanId ?? plan.id} "${plan.title}" and asks you:`,
    input.question,
    `Already tried: ${input.tried}`,
    'You are in its worktree, with its uncommitted changes. It may go on editing there while you read.',
    input.huddle
      ? 'This is a huddle: you are on the plan, so its notebook and conversation are yours too. Work it out together with the worker by session_send_text and notes, and stay until it can go on. Then call factory_investigate_answer with the conclusion, which closes your session.'
      : 'Find the answer, then call factory_investigate_answer once. That sends it to the worker and closes your session.',
  ].join('\n');
}

export class Investigations {
  /** Answered or ended by Helm: their going is no news to the worker. */
  private readonly ending = new Set<string>();

  constructor(private readonly deps: InvestigationsDeps) {}

  /** The live investigator helping one of these workers. */
  activeFor(workerIds: readonly string[]): SessionInfo | undefined {
    return this.deps.sessions().find(s => isInvestigator(s) && !!s.createdBySessionId && workerIds.includes(s.createdBySessionId));
  }

  /** Pass the answer to the worker, keep it in the plan's notebook, and end the investigation. */
  async answer(callerId: string | undefined, input: { answer: string }): Promise<{ ok: true; detail: string }> {
    const caller = callerId ? this.deps.getSession(callerId) : null;
    if (!caller || !isInvestigator(caller)) throw new Error('factory_investigate_answer is for an investigator.');
    const answer = cleanText('answer', input.answer);
    const worker = caller.createdBySessionId ? this.deps.getSession(caller.createdBySessionId) : null;
    if (!worker) throw new Error('The worker that asked is gone, so there is nobody to answer.');
    // First the worker: when it cannot be told, the investigator stays and can try again.
    await this.deps.message(worker.id, caller, `Answer from investigator "${caller.name}":\n${answer}\nCheck it before you build on it. You write the fix.`);
    this.note(worker, caller, answer);
    this.ending.add(caller.id);
    // After this call has returned: closing kills the CLI that is waiting for the reply.
    setImmediate(() => this.close(caller.id));
    return { ok: true, detail: 'The worker has your answer. Helm closes this session now.' };
  }

  /** End what a worker's investigators are doing: it lands, is parked or has gone, and they stand in its worktree. */
  endFor(workerId: string): void {
    for (const s of this.deps.sessions()) {
      if (isInvestigator(s) && s.createdBySessionId === workerId) {
        this.ending.add(s.id);
        this.close(s.id);
      }
    }
  }

  /** A session went. Its investigators go with it, and a worker whose investigator went without an answer hears so. */
  removed(session: SessionInfo): void {
    if (!isInvestigator(session)) return this.endFor(session.id);
    if (this.ending.delete(session.id)) return;
    const worker = session.createdBySessionId ? this.deps.getSession(session.createdBySessionId) : null;
    if (!worker) return;
    void this.deps.message(worker.id, null, `[Helm] Investigator "${session.name}" closed without an answer. Go on without it, or call factory_investigate again.`)
      .catch(error => logger.warn(`[Factory] Could not tell ${worker.name} that its investigator is gone: ${error}`));
  }

  private close(sessionId: string): void {
    try {
      if (this.deps.getSession(sessionId)) this.deps.close(sessionId);
    } catch (error) {
      this.ending.delete(sessionId);
      logger.warn(`[Factory] Could not close investigator ${sessionId}: ${error}`);
    }
  }

  private note(worker: SessionInfo, investigator: SessionInfo, answer: string): void {
    try {
      // A guess: nobody has checked it yet.
      this.deps.notebook()?.memory.createForSession(worker.id, {
        kind: 'guess', tldr: `Investigator: ${answer.split('\n')[0]}`.slice(0, NOTE_TITLE_MAX), content: `From "${investigator.name}".\n${answer}`,
      });
    } catch (error) {
      logger.warn(`[Factory] Could not note the answer of ${investigator.name} in the notebook: ${error}`);
    }
  }
}
