import type { MobileChatJournal } from '../mobile/mobile-chat-journal.js';
import type { ProfileRuntime } from '../session/profile-runtime.js';
import { RecycleBinPurgeQueue, type ScheduleImmediate } from '../session/recycle-bin-purge-queue.js';
import type { SessionTempCleanup } from '../session/session-temp-cleanup.js';
import { isOtherHelmRunning } from '../session/session-temp-startup.js';
import type { RecycleBinPurgeJob } from '../types/recycle-bin.js';
import { logger } from '../utils/logger.js';

/** Entries go within about this long after they expire, however long Helm runs. */
const EXPIRY_CHECK_MS = 60 * 60 * 1000;

interface ManagedProfile {
  runtime: ProfileRuntime;
  queue: RecycleBinPurgeQueue;
  onChanged: () => void;
}

/** Owns one fixed-store purge queue for every registered profile runtime. */
export class RecycleBinPurgeMaintenance {
  private readonly profiles = new Map<string, ManagedProfile>();
  private started = false;
  /** Another Helm can restore or close sessions, so from then on the lists in this one's memory are out of date. */
  private sawOtherHelm: boolean;
  private expiryTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: {
    chatJournal?: Pick<MobileChatJournal, 'pruneSession'>;
    scheduleImmediate?: ScheduleImmediate;
    sessionTemp?: Pick<SessionTempCleanup, 'remove' | 'retryLocked'>;
    /** Another Helm was there when this one started, see SessionTempStartup. */
    otherHelmAtStart?: boolean;
  } = {}) {
    this.sawOtherHelm = options.otherHelmAtStart ?? false;
  }

  add(runtime: ProfileRuntime): void {
    if (this.profiles.has(runtime.userProfileId)) return;
    const queue = new RecycleBinPurgeQueue(
      runtime.recycleBinManager,
      job => this.purge(runtime, job),
      this.options.scheduleImmediate,
    );
    const onChanged = () => queue.wake();
    runtime.recycleBinManager.on('recycle-bin:changed', onChanged);
    this.profiles.set(runtime.userProfileId, { runtime, queue, onChanged });
    if (this.started) this.startProfile(runtime, queue);
  }

  remove(profileId: string): void {
    const profile = this.profiles.get(profileId);
    if (!profile) return;
    profile.runtime.recycleBinManager.off('recycle-bin:changed', profile.onChanged);
    profile.queue.dispose();
    this.profiles.delete(profileId);
  }

  /** Called once after the first main window is visible. */
  start(): void {
    if (this.started) return;
    this.started = true;
    for (const { runtime, queue } of this.profiles.values()) this.startProfile(runtime, queue);
    this.expiryTimer = setInterval(() => this.checkAgain(), EXPIRY_CHECK_MS);
    this.expiryTimer.unref?.();
  }

  dispose(): void {
    clearInterval(this.expiryTimer);
    for (const profileId of [...this.profiles.keys()]) this.remove(profileId);
  }

  /** What a start does, for a Helm that runs for weeks: newly expired entries, failed purges, locked folders. */
  private checkAgain(): void {
    if (this.sawOtherHelm) return;
    if (isOtherHelmRunning()) {
      this.sawOtherHelm = true;
      logger.warn('[recycleBin] Another Helm uses the same data: no hourly clean-up until this one restarts');
      return;
    }
    for (const { runtime, queue } of this.profiles.values()) {
      this.queueExpired(runtime);
      queue.retryFailed();
    }
    void this.options.sessionTemp?.retryLocked();
  }

  private startProfile(runtime: ProfileRuntime, queue: RecycleBinPurgeQueue): void {
    this.queueExpired(runtime);
    queue.start();
  }

  private queueExpired(runtime: ProfileRuntime): void {
    try {
      runtime.recycleBinManager.pruneExpired();
    } catch (error) {
      logger.error(`[recycleBin] Failed to queue expired entries for profile ${runtime.userProfileId}: ${error}`);
    }
  }

  private purge(runtime: ProfileRuntime, job: RecycleBinPurgeJob): void {
    const { sessionId } = job.entry;
    // A session can have an older entry while it is open again, or closed again: its data is still in use.
    if (stillHasSession(runtime, job)) {
      logger.info(`[recycleBin] Kept the data of ${sessionId}: it is open, or has another bin entry`);
      return;
    }
    // Expiry never deletes memories. Those without a project go at a later start, with other orphans.
    if (job.kind !== 'expired') runtime.memoryManager.purgeSession(sessionId);
    // The one store all profiles share.
    if (![...this.profiles.values()].some(profile => stillHasSession(profile.runtime, job))) {
      this.options.chatJournal?.pruneSession(sessionId, true);
    }
    runtime.artifactManager.clearSession(sessionId, true);
    runtime.draftManager.clearSession(sessionId, true);
    runtime.todoManager.clearSession(sessionId, true);

    const tempPaths = runtime.artifactTempRegistry.pathsFor(sessionId);
    runtime.artifactTempRegistry.drain(sessionId);
    const remaining = runtime.artifactTempRegistry.pathsFor(sessionId).length;
    if (remaining > 0) throw new Error(`Could not delete ${remaining}/${tempPaths.length} temp copies`);

    // Last, and not awaited: a locked folder must not hold up this job. The hourly check gets what is left.
    void this.options.sessionTemp?.remove(sessionId, job.entry.id);
  }
}

/** Whether the profile has the session open, or another bin entry for it than the one being purged. */
function stillHasSession(runtime: ProfileRuntime, { entry }: RecycleBinPurgeJob): boolean {
  return runtime.sessionManager.getAllSessions().some(session => session.id === entry.sessionId)
    || runtime.recycleBinManager.retainsSession(entry.sessionId, entry.id);
}
