/**
 * FactoryManager — the profile's Factory instances (see docs/software-factory.md).
 *
 * A factory is configuration plus identity: which project, which branch, how
 * many workers, whether Helm pushes after a merge. Live membership is not
 * stored here; a session says which factory it is in (`factoryId`), and the
 * manager asks the session table, so the two can never disagree.
 */
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { appendEvent } from './factory-event-log.js';
import { normalizeToolPools } from './factory-tool-pools.js';
import { normalizeFactoryContextLimits } from './context-limits.js';
import { DEFAULT_MAX_WORKERS, MAX_FACTORY_WORKERS, MAX_UAT_EVERY, type Factory, type FactoryEvent, type FactoryHuddleRequest, type FactoryParkedPlan, type FactoryMerge, type FactoryMergeLanded, type FactoryPending, type FactoryUatRound } from '../types/factory.js';

/** The note on an ask the user answered without the asker calling factory_settle. */
export const ANSWERED_OUTSIDE = 'answered outside factory_ask';

/** How many settled asks a factory remembers. */
export const SETTLED_ASKS_KEPT = 10;
/** How many merges a factory remembers. */
export const MERGES_KEPT = 20;

/** An empty ask list is not stored. */
function withAsks(factory: Factory, asks: FactoryPending[]): Factory {
  const { asks: _asks, ...rest } = factory;
  return asks.length ? { ...rest, asks } : rest;
}

export interface FactoryManagerDeps {
  initial?: readonly Factory[];
  persist: (factories: Factory[]) => void;
  projectExists: (projectId: string) => boolean;
  /** Check a picked repository belongs to the project and make it a project folder; returns the path to store. Throws when it does not belong. */
  adoptRepo?: (projectId: string, repoPath: string) => string;
  /** Live sessions in the factory, manager included. */
  liveSessionCount: (factoryId: string) => number;
}

/** The toolPools field as stored: only roles with a pool, absent when none. */
function withToolPools(value: unknown): { toolPools?: Factory['toolPools'] } {
  const pools = normalizeToolPools(value);
  return pools ? { toolPools: pools } : {};
}

function withContextLimits(value: unknown): { contextLimits?: Factory['contextLimits'] } {
  const limits = normalizeFactoryContextLimits(value);
  return limits ? { contextLimits: limits } : {};
}

/** The UAT fields as stored: a blank prompt is dropped; the cadence is checked in validated(). */
function withUat(every: number | undefined, prompt: string | undefined): Pick<Factory, 'uatEvery' | 'uatPrompt'> {
  const text = typeof prompt === 'string' ? prompt.trim() : '';
  return { ...(every !== undefined ? { uatEvery: every } : {}), ...(text ? { uatPrompt: text } : {}) };
}

export type CreateFactoryParams = Pick<Factory, 'projectId' | 'name' | 'targetBranch'> & Partial<Pick<Factory, 'repoPath' | 'maxWorkers' | 'pushToRemote' | 'keepWarmManagers' | 'keepWarmWorkers' | 'toolPools' | 'contextLimits' | 'uatEvery' | 'uatPrompt'>>;
export type UpdateFactoryParams = Partial<Pick<Factory, 'name' | 'targetBranch' | 'maxWorkers' | 'pushToRemote' | 'keepWarmManagers' | 'keepWarmWorkers' | 'toolPools' | 'contextLimits' | 'uatEvery' | 'uatPrompt'>>;

/** Which keep-warm toggle a role follows: managers (FM + SM) or workers (everything else, reviewers included). */
export type KeepWarmGroup = 'managers' | 'workers';
/** Emitted as 'keep-warm' when a factory's toggle flips. */
export interface FactoryKeepWarmChange { factory: Factory; group: KeepWarmGroup; on: boolean }

/** Conservative on purpose: the name reaches git argv and a worktree path. */
const BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9][A-Za-z0-9._/-]*(?<![/.])$/;

export class FactoryManager extends EventEmitter {
  private readonly factories = new Map<string, Factory>();

  constructor(private readonly deps: FactoryManagerDeps) {
    super();
    for (const factory of deps.initial ?? []) this.factories.set(factory.id, { ...factory });
  }

  list(projectId?: string): Factory[] {
    return [...this.factories.values()].filter(f => !projectId || f.projectId === projectId).map(f => ({ ...f }));
  }

  get(id: string): Factory | null {
    const factory = this.factories.get(id);
    return factory ? { ...factory } : null;
  }

  create(params: CreateFactoryParams): Factory {
    if (!this.deps.projectExists(params.projectId)) throw new Error(`Project not found: ${params.projectId}`);
    const repoPath = params.repoPath?.trim() ? (this.deps.adoptRepo?.(params.projectId, params.repoPath.trim()) ?? params.repoPath.trim()) : undefined;
    const factory = this.validated({
      id: randomUUID(),
      projectId: params.projectId,
      name: params.name,
      ...(repoPath ? { repoPath } : {}),
      targetBranch: params.targetBranch,
      maxWorkers: params.maxWorkers ?? DEFAULT_MAX_WORKERS,
      pushToRemote: params.pushToRemote ?? true,
      // Managers are warm unless asked otherwise: a cold manager re-reads its whole context on every wake.
      ...(params.keepWarmManagers !== false ? { keepWarmManagers: true } : {}),
      ...(params.keepWarmWorkers ? { keepWarmWorkers: true } : {}),
      ...withToolPools(params.toolPools),
      ...withContextLimits(params.contextLimits),
      ...withUat(params.uatEvery, params.uatPrompt),
    });
    this.factories.set(factory.id, factory);
    this.changed();
    return { ...factory };
  }

  update(id: string, update: UpdateFactoryParams): Factory {
    const existing = this.mustGet(id);
    // The recorded push URL belongs to a branch and a decision to push: change either and it is re-learned.
    const { pushUrl: recordedUrl, keepWarmManagers: wasManagers, keepWarmWorkers: wasWorkers, toolPools: oldPools, contextLimits: oldLimits, uatEvery: oldEvery, uatPrompt: oldPrompt, ...withoutUrl } = existing;
    const managers = update.keepWarmManagers ?? wasManagers === true;
    const workers = update.keepWarmWorkers ?? wasWorkers === true;
    const keepUrl = recordedUrl !== undefined
      && (update.targetBranch === undefined || update.targetBranch === existing.targetBranch)
      && (update.pushToRemote === undefined || update.pushToRemote === existing.pushToRemote);
    const factory = this.validated({
      ...withoutUrl,
      ...(keepUrl ? { pushUrl: recordedUrl } : {}),
      name: update.name ?? existing.name,
      targetBranch: update.targetBranch ?? existing.targetBranch,
      maxWorkers: update.maxWorkers ?? existing.maxWorkers,
      pushToRemote: update.pushToRemote ?? existing.pushToRemote,
      ...(managers ? { keepWarmManagers: true } : {}),
      ...(workers ? { keepWarmWorkers: true } : {}),
      ...withToolPools(update.toolPools !== undefined ? update.toolPools : oldPools),
      ...withContextLimits(update.contextLimits !== undefined ? update.contextLimits : oldLimits),
      ...withUat(update.uatEvery !== undefined ? update.uatEvery : oldEvery, update.uatPrompt !== undefined ? update.uatPrompt : oldPrompt),
    });
    this.factories.set(id, factory);
    this.changed();
    // Only an actual flip reaches live members, so a per-session keep-warm choice survives unrelated edits.
    if (managers !== (wasManagers === true)) this.emit('keep-warm', { factory: { ...factory }, group: 'managers', on: managers } satisfies FactoryKeepWarmChange);
    if (workers !== (wasWorkers === true)) this.emit('keep-warm', { factory: { ...factory }, group: 'workers', on: workers } satisfies FactoryKeepWarmChange);
    return { ...factory };
  }

  /** Store one sequence's UAT round state (session/factory-uat.ts decides it). */
  setUatRound(id: string, sequenceId: string, round: FactoryUatRound): Factory {
    const factory = this.mustGet(id);
    const factoryNext = { ...factory, uatRounds: { ...factory.uatRounds, [sequenceId]: { ...round } } };
    this.factories.set(id, factoryNext);
    this.changed();
    return { ...factoryNext };
  }

  /** Remember where this factory pushes, so a later change of the remote's URL is noticed instead of followed. */
  recordPushUrl(id: string, url: string): Factory {
    const factory = { ...this.mustGet(id), pushUrl: url };
    this.factories.set(id, factory);
    this.changed();
    return { ...factory };
  }

  /** Pause or resume the factory: while paused, no spawn and no merge; running workers carry on. Only the user does this. */
  setPaused(id: string, paused: boolean): Factory {
    const { paused: was, ...rest } = this.mustGet(id);
    const moved = (was === true) !== paused;
    const events = moved ? appendEvent(rest.events, { at: Date.now(), kind: paused ? 'pause' : 'resume', text: paused ? 'Paused by you' : 'Resumed by you' }) : rest.events;
    const factory: Factory = { ...rest, ...(events ? { events } : {}), ...(paused ? { paused: true } : {}) };
    this.factories.set(id, factory);
    this.changed();
    // Apart from 'changed', which also fires on every logged event: this one is worth waking a phone for.
    if (moved) this.emit('paused', id);
    return { ...factory };
  }

  /** Log a floor event that has no other home (spawn, refusals); see session/factory-event-log.ts. */
  recordEvent(id: string, event: FactoryEvent): Factory {
    const factory = this.mustGet(id);
    return this.put({ ...factory, events: appendEvent(factory.events, event) });
  }

  /** Add a sequence to the factory's list. Idempotent: returns false when it was already listed. */
  addSequence(id: string, sequenceId: string): boolean {
    const factory = this.mustGet(id);
    if (factory.sequenceIds?.includes(sequenceId)) return false;
    this.put({ ...factory, sequenceIds: [...(factory.sequenceIds ?? []), sequenceId] });
    return true;
  }

  /** Drop a sequence from the factory's list (factory_remove_sequence). Returns false when it was not listed. */
  removeSequence(id: string, sequenceId: string): boolean {
    const factory = this.mustGet(id);
    if (!factory.sequenceIds?.includes(sequenceId)) return false;
    this.put({ ...factory, sequenceIds: factory.sequenceIds.filter(listed => listed !== sequenceId) });
    return true;
  }

  /** Record the question a manager is waiting on: one open ask per manager, so asking again replaces the caller's own. */
  setPending(id: string, ask: FactoryPending): Factory {
    const factory = this.mustGet(id);
    const asks = [...(factory.asks ?? []).filter(open => open.sessionId !== ask.sessionId), ask];
    return this.put({ ...factory, asks });
  }

  /**
   * Settle the ask of `sessionId` (or every ask, when omitted): it moves into the short settled
   * history with the answer, if one was given. Returns false when there was nothing to settle.
   */
  clearPending(id: string, sessionId?: string, answer?: string, now: number = Date.now()): boolean {
    const factory = this.mustGet(id);
    const settling = (factory.asks ?? []).filter(ask => !sessionId || ask.sessionId === sessionId);
    if (!settling.length) return false;
    const settled = [...(factory.settledAsks ?? []), ...settling.map(ask => ({ ...ask, settledAt: now, ...(answer?.trim() ? { answer: answer.trim() } : {}) }))]
      .slice(-SETTLED_ASKS_KEPT);
    this.put({ ...factory, asks: (factory.asks ?? []).filter(ask => !settling.includes(ask)), settledAsks: settled });
    return true;
  }

  /**
   * Log what factory_merge did, for the floor's merge rail; the oldest drop past MERGES_KEPT.
   * A branch has at most one open conflict: any newer entry for it (landed or conflicting again) replaces it.
   */
  recordMerge(id: string, merge: FactoryMerge): Factory {
    const factory = this.mustGet(id);
    const kept = (factory.merges ?? []).filter(entry => !(entry.state === 'conflict' && entry.from === merge.from));
    return this.put({ ...factory, merges: [...kept, { ...merge }].slice(-MERGES_KEPT) });
  }

  /** A retried push of the target branch carries every merge whose push failed: they all take its outcome. */
  settleFailedPushes(id: string, push: Pick<FactoryMergeLanded, 'push' | 'error'>): Factory {
    const factory = this.mustGet(id);
    const failed = (factory.merges ?? []).filter(entry => entry.state === 'merged' && entry.push === 'failed').length;
    if (!failed) return { ...factory };
    const merges = (factory.merges ?? []).map(entry => {
      if (entry.state !== 'merged' || entry.push !== 'failed') return entry;
      const { error: _error, ...rest } = entry;
      return { ...rest, ...push };
    });
    const what = `${failed} merge${failed === 1 ? '' : 's'}`;
    const events = appendEvent(factory.events, {
      at: Date.now(), kind: 'pushRetry',
      text: push.push === 'failed' ? `Push retry failed: ${what} still not on the remote` : `Push retry ${push.push === 'ok' ? 'pushed' : push.push}: ${what}`,
      ...(push.error ? { detail: push.error } : {}),
    });
    return this.put({ ...factory, merges, events });
  }

  /**
   * The asker got a human-sent prompt at `promptAt` (typed in its terminal, or a desktop/phone chat reply):
   * that is the user answering outside factory_ask, so an ask it made before then settles. Returns true when one did.
   */
  settleAnsweredOutside(sessionId: string, promptAt: number): boolean {
    let settled = false;
    for (const factory of this.factories.values()) {
      if (!factory.asks?.some(ask => ask.sessionId === sessionId && ask.at < promptAt)) continue;
      settled = this.clearPending(factory.id, sessionId, ANSWERED_OUTSIDE, promptAt) || settled;
    }
    return settled;
  }

  /** Replace the open huddle requests (session/huddle-requests.ts decides them); an empty list is not stored. */
  setHuddleRequests(id: string, requests: readonly FactoryHuddleRequest[]): void {
    const { huddleRequests: _old, ...rest } = this.mustGet(id);
    this.put(requests.length ? { ...rest, huddleRequests: [...requests] } : rest);
  }

  /** The plans whose worktree waits for a next worker (factory_park). An empty list drops the field. */
  setParked(id: string, parked: readonly FactoryParkedPlan[]): void {
    const { parked: _old, ...rest } = this.mustGet(id);
    this.put(parked.length ? { ...rest, parked: [...parked] } : rest);
  }

  /** The session that asked has gone (closed, crashed, removed): it can never settle its ask, so the ask is dropped. Its huddle request goes with it. */
  clearPendingForSession(sessionId: string): boolean {
    const huddles = this.mapHuddleRequests(sessionId, () => []);
    return this.mapAsks(sessionId, () => null) || huddles;
  }

  /** A session was replaced by another (CLI switch): the question or huddle request it made is the replacement's. */
  movePending(fromSessionId: string, toSessionId: string): boolean {
    const huddles = this.mapHuddleRequests(fromSessionId, request => [{ ...request, sessionId: toSessionId }]);
    return this.mapAsks(fromSessionId, ask => ({ ...ask, sessionId: toSessionId })) || huddles;
  }

  /** A factory with live sessions is still running work; deleting it would orphan them. */
  delete(id: string): void {
    this.mustGet(id);
    const live = this.deps.liveSessionCount(id);
    if (live > 0) throw new Error(`Factory has ${live} live session(s): merge or close them first`);
    this.factories.delete(id);
    this.changed();
  }

  mustGet(id: string): Factory {
    const factory = this.factories.get(id);
    if (!factory) throw new Error(`Factory not found: ${id}`);
    return factory;
  }

  private validated(factory: Factory): Factory {
    const name = typeof factory.name === 'string' ? factory.name.trim() : '';
    if (!name) throw new Error('Factory name is required');
    if (typeof factory.targetBranch !== 'string' || !BRANCH_NAME.test(factory.targetBranch)) {
      throw new Error('targetBranch must be a plain git branch name (letters, digits, . _ - /)');
    }
    if (!Number.isInteger(factory.maxWorkers) || factory.maxWorkers < 1 || factory.maxWorkers > MAX_FACTORY_WORKERS) {
      throw new Error(`maxWorkers must be a whole number from 1 to ${MAX_FACTORY_WORKERS}`);
    }
    if (typeof factory.pushToRemote !== 'boolean') throw new Error('pushToRemote must be a boolean');
    if (factory.uatEvery !== undefined && (!Number.isInteger(factory.uatEvery) || factory.uatEvery < 0 || factory.uatEvery > MAX_UAT_EVERY)) {
      throw new Error(`uatEvery must be a whole number from 0 (no UAT rounds) to ${MAX_UAT_EVERY}`);
    }
    return { ...factory, name };
  }

  /** Rewrite (or drop, on null) the asks of one session across every factory. */
  private mapAsks(sessionId: string, map: (ask: FactoryPending) => FactoryPending | null): boolean {
    let touched = false;
    for (const factory of [...this.factories.values()]) {
      if (!factory.asks?.some(ask => ask.sessionId === sessionId)) continue;
      const asks = factory.asks.flatMap(ask => ask.sessionId === sessionId ? [map(ask)].filter((a): a is FactoryPending => a !== null) : [ask]);
      this.factories.set(factory.id, withAsks(factory, asks));
      touched = true;
    }
    if (touched) this.changed();
    return touched;
  }

  private mapHuddleRequests(sessionId: string, map: (request: FactoryHuddleRequest) => FactoryHuddleRequest[]): boolean {
    const touched = [...this.factories.values()].filter(factory => factory.huddleRequests?.some(request => request.sessionId === sessionId));
    for (const { id, huddleRequests } of touched) this.setHuddleRequests(id, huddleRequests!.flatMap(request => request.sessionId === sessionId ? map(request) : [request]));
    return touched.length > 0;
  }

  private put(factory: Factory): Factory {
    const stored = withAsks(factory, factory.asks ?? []);
    this.factories.set(stored.id, stored);
    this.changed();
    return { ...stored };
  }

  private changed(): void {
    this.deps.persist(this.list());
    this.emit('changed', this.list());
  }
}
