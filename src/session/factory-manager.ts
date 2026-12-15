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
import { DEFAULT_MAX_WORKERS, MAX_FACTORY_WORKERS, type Factory, type FactoryPending } from '../types/factory.js';

export interface FactoryManagerDeps {
  initial?: readonly Factory[];
  persist: (factories: Factory[]) => void;
  projectExists: (projectId: string) => boolean;
  /** Live sessions in the factory, manager included. */
  liveSessionCount: (factoryId: string) => number;
}

export type CreateFactoryParams = Pick<Factory, 'projectId' | 'name' | 'targetBranch'> & Partial<Pick<Factory, 'maxWorkers' | 'pushToRemote'>>;
export type UpdateFactoryParams = Partial<Pick<Factory, 'name' | 'targetBranch' | 'maxWorkers' | 'pushToRemote'>>;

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
    const factory = this.validated({
      id: randomUUID(),
      projectId: params.projectId,
      name: params.name,
      targetBranch: params.targetBranch,
      maxWorkers: params.maxWorkers ?? DEFAULT_MAX_WORKERS,
      pushToRemote: params.pushToRemote ?? true,
    });
    this.factories.set(factory.id, factory);
    this.changed();
    return { ...factory };
  }

  update(id: string, update: UpdateFactoryParams): Factory {
    const existing = this.mustGet(id);
    // The recorded push URL belongs to a branch and a decision to push: change either and it is re-learned.
    const { pushUrl: recordedUrl, ...withoutUrl } = existing;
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
    });
    this.factories.set(id, factory);
    this.changed();
    return { ...factory };
  }

  /** Remember where this factory pushes, so a later change of the remote's URL is noticed instead of followed. */
  recordPushUrl(id: string, url: string): Factory {
    const factory = { ...this.mustGet(id), pushUrl: url };
    this.factories.set(id, factory);
    this.changed();
    return { ...factory };
  }

  /** Record the question a manager is waiting on; one slot per factory, so another session's open question blocks it. */
  setPending(id: string, pending: FactoryPending): Factory {
    const factory = this.mustGet(id);
    if (factory.pending && factory.pending.sessionId !== pending.sessionId) {
      throw new Error(`Another session ("${factory.pending.roleId}") already has a question open for the user: "${factory.pending.question}". It settles it with factory_settle.`);
    }
    this.factories.set(id, { ...factory, pending });
    this.changed();
    return { ...factory, pending };
  }

  /** Clear the pending question; only the session that asked it may (or anyone, when `bySessionId` is omitted). */
  clearPending(id: string, bySessionId?: string): boolean {
    const factory = this.mustGet(id);
    if (!factory.pending || (bySessionId && factory.pending.sessionId !== bySessionId)) return false;
    const { pending: _pending, ...rest } = factory;
    this.factories.set(id, rest);
    this.changed();
    return true;
  }

  /**
   * The session that asked has gone (closed, crashed, removed): its question can never be settled by
   * it, and the single pending slot would block every other manager of the factory for good.
   */
  clearPendingForSession(sessionId: string): boolean {
    let cleared = false;
    for (const factory of [...this.factories.values()]) {
      if (factory.pending?.sessionId !== sessionId) continue;
      const { pending: _pending, ...rest } = factory;
      this.factories.set(factory.id, rest);
      cleared = true;
    }
    if (cleared) this.changed();
    return cleared;
  }

  /** A session was replaced by another (CLI switch): the question it asked is the replacement's to settle. */
  movePending(fromSessionId: string, toSessionId: string): boolean {
    let moved = false;
    for (const factory of [...this.factories.values()]) {
      if (factory.pending?.sessionId !== fromSessionId) continue;
      this.factories.set(factory.id, { ...factory, pending: { ...factory.pending, sessionId: toSessionId } });
      moved = true;
    }
    if (moved) this.changed();
    return moved;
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
    return { ...factory, name };
  }

  private changed(): void {
    this.deps.persist(this.list());
    this.emit('changed', this.list());
  }
}
