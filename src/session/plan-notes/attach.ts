import type { SessionManager } from '../manager.js';
import type { MemoryManager, MemoryWrite } from '../memory-manager.js';
import type { PlanManager } from '../plan-manager.js';
import type { ProjectStore } from '../project-store.js';
import type { SessionRemovedEvent } from '../../types/session.js';
import { FileNotes } from './file-notes.js';
import { minutesLeft, type NotePoolLimits } from './note-clock.js';
import { PlanNoteFeed } from './note-feed.js';
import { isUsersQuestion } from './note-pool.js';
import { ProjectFiles } from './project-files.js';
import { ToldStore } from './told-store.js';

export interface PlanNotes {
  feed: PlanNoteFeed;
  fileNotes: FileNotes;
  dispose(): void;
}

/** Connect one profile's plan notes to the memories, claims and sessions they follow. */
export function attachPlanNotes(options: {
  toldFile: string;
  memoryManager: MemoryManager;
  planManager: PlanManager;
  sessionManager: SessionManager;
  projectStore: ProjectStore;
  noteLimits: () => NotePoolLimits;
}): PlanNotes {
  const { memoryManager, planManager, sessionManager, projectStore } = options;
  const told = new ToldStore(options.toldFile);
  const feed = new PlanNoteFeed({
    plansOf: (sessionId) => {
      // A plan that is claimed but not started yet is not among the active ones.
      const fresh = planManager.claimedItemFor(sessionId);
      const plans = [...planManager.getDoingForSession(sessionId), ...(fresh ? [fresh] : [])];
      return [...new Map(plans.map(({ id, humanId }) => [id, { id, humanId }])).values()];
    },
    // The plan's conversation brings the user's question itself; here it is news only once somebody worked on it.
    notesOf: (sessionId, planId) => memoryManager.listRecordsForSession(sessionId, { planId })
      .filter((note) => !isUsersQuestion(note) || note.taken || note.tried || note.answeredBy),
    getNote: (id) => memoryManager.getRecord(id),
    nameOf: (sessionId) => sessionManager.getSession(sessionId)?.name,
    minutesLeft: (taken) => minutesLeft(taken, options.noteLimits(), Date.now()),
    mustGuessFirst: (sessionId, planId) => memoryManager.mustGuessFirst(sessionId, planId),
    isHeldBack: (sessionId, noteId) => memoryManager.isHeldBack(sessionId, noteId),
  }, told);
  const fileNotes: FileNotes = new FileNotes({
    projectOf: (sessionId) => {
      const projectId = sessionManager.getSession(sessionId)?.projectId;
      const project = projectId ? projectStore.getById(projectId) : undefined;
      return project ? { id: project.id, root: project.canonicalPath, dirs: [project.canonicalPath, ...project.alternatePaths ?? []] } : null;
    },
    notesOfProject: (projectId) => memoryManager.listProjectRecords(projectId),
    visibleNotes: (sessionId, ids) => memoryManager.listRecordsForSession(sessionId, { ids, hideGuesses: true }),
    getNote: (id) => memoryManager.getRecord(id),
    files: new ProjectFiles(() => fileNotes.filesChanged()),
  }, told);

  const onMemoryChanged = ({ written }: { written?: MemoryWrite }) => {
    fileNotes.invalidate();
    if (!written) return;
    feed.recordWrite(written);
    fileNotes.recordWrite(written);
  };
  const onSessionRemoved = ({ sessionId }: SessionRemovedEvent) => {
    feed.forget(sessionId);
    fileNotes.forget(sessionId);
  };
  const offProjects = projectStore.onChanged(() => fileNotes.filesChanged());
  const onSessionsRestored = ({ loaded }: { loaded: boolean }) => {
    // Without a readable session list nobody can say which sessions are gone.
    if (loaded) told.keepOnly(new Set(sessionManager.getAllSessions().map((session) => session.id)));
  };
  memoryManager.on('memory:changed', onMemoryChanged);
  sessionManager.on('session:removed', onSessionRemoved);
  sessionManager.on('sessions:restored', onSessionsRestored);

  return {
    feed,
    fileNotes,
    dispose: () => {
      offProjects();
      memoryManager.off('memory:changed', onMemoryChanged);
      sessionManager.off('session:removed', onSessionRemoved);
      sessionManager.off('sessions:restored', onSessionsRestored);
      told.dispose();
    },
  };
}
