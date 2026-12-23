import type { SessionManager } from '../manager.js';
import type { MemoryManager, MemoryWrite } from '../memory-manager.js';
import type { PlanManager } from '../plan-manager.js';
import type { NotePool } from '../plan-notes/note-pool.js';
import type { ProjectStore } from '../project-store.js';
import type { SessionInfo, SessionRemovedEvent } from '../../types/session.js';
import type { PlanItem } from '../../types/plan.js';
import { logger } from '../../utils/logger.js';
import { PlanChatFeed } from './plan-chat-feed.js';
import { PlanChatStore } from './plan-chat-store.js';
import { PlanChat } from './plan-chat.js';

export interface AttachedPlanChat {
  chat: PlanChat;
  feed: PlanChatFeed;
  dispose(): void;
}

interface MemoryChange {
  id?: string;
  ids?: string[];
  written?: MemoryWrite;
}

/** Connect one profile's plan conversations to the claims, notes and sessions they show. */
export function attachPlanChat(options: {
  dir: string;
  memoryManager: MemoryManager;
  notePool: NotePool;
  planManager: PlanManager;
  sessionManager: SessionManager;
  projectStore: ProjectStore;
  membersOfPlan: (planId: string) => string[];
}): AttachedPlanChat {
  const { memoryManager, planManager, sessionManager, projectStore, membersOfPlan } = options;
  const chat = new PlanChat({
    store: new PlanChatStore(options.dir),
    memory: memoryManager,
    pool: options.notePool,
    getPlan: (planId) => planManager.getItem(planId),
    claimantsOf: (plan) => membersOfPlan(plan.id),
    getSession: (sessionId) => sessionManager.getSession(sessionId),
    allSessions: () => sessionManager.getAllSessions(),
    projectOf: (plan: PlanItem) => plan.projectId ?? projectStore.findByPath(plan.dirPath)?.id ?? null,
  });

  // The write that caused the event is already saved: a conversation that cannot follow must not make it look failed.
  const guarded = <T extends unknown[]>(listener: (...args: T) => void) => (...args: T) => {
    try { listener(...args); }
    catch (error) { logger.error(`[PlanChat] Could not follow a change: ${String(error)}`); }
  };
  const known = () => chat.knownPlans().filter((planId) => planManager.getItem(planId));

  const onMemoryChanged = guarded(({ id, ids, written }: MemoryChange) => {
    if (written) chat.recordWrite(written);
    const plans = new Set([id, ...ids ?? []].map((noteId) => (noteId ? memoryManager.getRecord(noteId)?.planId : undefined)));
    // A deleted note no longer says which plan it was on.
    const gone = id !== undefined && !memoryManager.getRecord(id);
    for (const planId of known()) if (gone || plans.has(planId)) chat.touch(planId);
  });
  const onPlanChanged = guarded((dirPath: string) => {
    for (const planId of known()) {
      if (planManager.getItem(planId)?.dirPath !== dirPath) continue;
      chat.membersChanged(planId);
      chat.touch(planId);
    }
  });
  // A session is updated many times a minute; only this much of it is on the screens.
  const shown = new Map<string, string>();
  const onSessionUpdated = guarded((session: SessionInfo) => {
    const now = JSON.stringify([session.name, session.frozen, session.hookStall?.reason, session.activityLevel, session.factoryRoleId, session.hooked]);
    if (shown.get(session.id) === now) return;
    shown.set(session.id, now);
    for (const plan of chat.plansOf(session.id)) chat.touch(plan.id);
  });
  const onSessionRemoved = guarded(({ sessionId, reason }: SessionRemovedEvent) => {
    shown.delete(sessionId);
    if (reason !== 'restore-rollback') chat.forget(sessionId);
  });
  const onSessionsRestored = guarded(({ loaded }: { loaded: boolean }) => {
    if (loaded) for (const planId of known()) chat.touch(planId);
  });
  memoryManager.on('memory:changed', onMemoryChanged);
  planManager.on('plan:changed', onPlanChanged);
  sessionManager.on('session:updated', onSessionUpdated);
  sessionManager.on('session:removed', onSessionRemoved);
  sessionManager.on('sessions:restored', onSessionsRestored);

  return {
    chat,
    feed: new PlanChatFeed(chat),
    dispose: () => {
      memoryManager.off('memory:changed', onMemoryChanged);
      planManager.off('plan:changed', onPlanChanged);
      sessionManager.off('session:updated', onSessionUpdated);
      sessionManager.off('session:removed', onSessionRemoved);
      sessionManager.off('sessions:restored', onSessionsRestored);
      chat.removeAllListeners();
    },
  };
}
