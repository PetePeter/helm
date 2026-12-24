/**
 * When Helm closes a factory helper by itself. A helper holds one of its factory's worker slots, so one
 * that reported to its manager goes after five quiet minutes; one that never reported goes before its
 * prompt cache lapses. In doubt it stays: a helper that works, waits or has unsaved work is never closed.
 */
import type { SessionInfo } from '../types/session.js';
import { git } from './factory-git.js';
import { findOpenPrompt, showsBusyHint } from './open-prompt.js';
import { logger } from '../utils/logger.js';

export const HELPER_QUIET_MS = 5 * 60_000;
/** Often enough for the ten-second margin before a cache lapses. */
export const HELPER_CHECK_MS = 5_000;
/** `git status` on a large checkout is not cheap: a helper it kept is looked at again after this. */
const UNSAVED_RECHECK_MS = 60_000;
/** A checkout with more dirt than this gets no snapshot: it is saved with the session. */
const MAX_SNAPSHOT_ENTRIES = 500;
const MAX_NAMED_FILES = 5;

export interface HelperCloseDeps {
  sessions(): SessionInfo[];
  getSession(id: string): SessionInfo | null;
  updateSession(id: string, patch: Partial<SessionInfo>): unknown;
  hasWaitingTodo(id: string): boolean;
  hasUnsentInput(id: string): boolean;
  /** The visible rows of its terminal. */
  readScreen(id: string): Promise<string[]>;
  cacheLimitMs(session: SessionInfo): number;
  close(id: string): void;
  /** False when it has no manager to tell now; rejects when the message did not arrive. */
  tellManager(helper: SessionInfo, text: string): Promise<boolean>;
  now(): number;
}

/** The uncommitted changes and new files of a checkout, as git status lines; undefined when git cannot say or there are too many. */
export async function checkoutSnapshot(dir: string): Promise<string[] | undefined> {
  try {
    const lines = (await git(dir, ['status', '--porcelain', '--untracked-files=normal'])).split('\n').filter(Boolean);
    return lines.length > MAX_SNAPSHOT_ENTRIES ? undefined : lines;
  } catch (error) {
    logger.warn(`[FactoryHelper] No git status for ${dir}: ${error}`);
    return undefined;
  }
}

export class HelperCloser {
  /** A restored helper has no activity level until its CLI shows life, so quiet never counts from before this. */
  private readonly startedAt: number;
  private readonly unsavedUntil = new Map<string, number>();
  /** Helpers without a report whose manager knows that unsaved work keeps them open. */
  private readonly toldUnreported = new Set<string>();
  private pass: Promise<void> | null = null;

  constructor(private readonly deps: HelperCloseDeps) {
    this.startedAt = deps.now();
  }

  /** One look at every helper; a pass still running is joined. */
  check(): Promise<void> {
    this.pass ??= this.run().finally(() => { this.pass = null; });
    return this.pass;
  }

  private async run(): Promise<void> {
    for (const id of this.unsavedUntil.keys()) if (!this.deps.getSession(id)) this.unsavedUntil.delete(id);
    for (const id of this.toldUnreported) if (!this.deps.getSession(id)) this.toldUnreported.delete(id);
    for (const { id, helperForFactoryId } of this.deps.sessions()) {
      if (!helperForFactoryId) continue;
      try {
        await this.closeWhenDone(id);
      } catch (error) {
        logger.warn(`[FactoryHelper] Could not close helper ${id}: ${error}`);
      }
    }
  }

  private async closeWhenDone(id: string): Promise<void> {
    const session = this.deps.getSession(id);
    if (!session || !this.isDue(session) || (this.unsavedUntil.get(id) ?? 0) > this.deps.now()) return;
    if (await this.screenIsBusy(session)) return;
    const unsaved = await this.unsavedFiles(session);
    // A prompt, a question or a freeze may have come while the screen and git were read.
    const current = this.deps.getSession(id);
    if (!current || !this.isDue(current)) return;
    if (unsaved === null || unsaved.length > 0) return this.keepUnsaved(current, unsaved);
    logger.info(`[FactoryHelper] Closing ${current.name} (${id}): ${current.helperReport ? 'reported and quiet' : 'its cache is about to lapse'}`);
    this.deps.close(id);
  }

  private isDue(session: SessionInfo): boolean {
    const { helperReport: report } = session;
    // A resumed CLI is green for ten minutes with no turn running; its report still says it is done.
    const onlyResumed = Boolean(report && session.reportsTo && session.resumedIdle);
    if (session.frozen || session.locked || (session.activityLevel === 'active' && !onlyResumed) || session.pendingSubagents) return false;
    if (report?.awaitingReply || this.deps.hasWaitingTodo(session.id) || this.deps.hasUnsentInput(session.id)) return false;
    const now = this.deps.now();
    if (session.activityLevel === undefined && now - this.startedAt < HELPER_QUIET_MS) return false;
    // The cache limit must not cut the manager's time to answer short: after a long job it has already passed.
    // Without reportsTo the user took the helper over: the report was not for them.
    if (report && session.reportsTo) {
      // lastActiveAt then follows what its idle terminal prints; lastPromptAt is the resume itself.
      const lastActiveAt = onlyResumed ? 0 : session.lastActiveAt ?? 0;
      const quietSince = Math.max(report.at, session.lastPromptAt ?? 0, lastActiveAt, this.startedAt);
      return now - quietSince >= HELPER_QUIET_MS;
    }
    const anchor = session.lastPromptAt ?? session.createdAt;
    return anchor !== undefined && now - anchor >= this.deps.cacheLimitMs(session);
  }

  /** The dot leaves green during one long silent tool call, so the screen has the last word. Unreadable counts as busy. */
  private async screenIsBusy(session: SessionInfo): Promise<boolean> {
    if (session.apiTool) return false;
    const screen = await this.deps.readScreen(session.id);
    return showsBusyHint(screen) || findOpenPrompt(screen) !== null;
  }

  /** Changed and new files since the helper started; null when nobody can say. */
  private async unsavedFiles(session: SessionInfo): Promise<string[] | null> {
    const before = session.helperCheckout;
    const now = before && session.workingDir ? await checkoutSnapshot(session.workingDir) : undefined;
    if (!before || !now) return null;
    const known = new Set(before);
    return now.filter(line => !known.has(line)).map(line => line.slice(3));
  }

  private async keepUnsaved(session: SessionInfo, files: string[] | null): Promise<void> {
    this.unsavedUntil.set(session.id, this.deps.now() + UNSAVED_RECHECK_MS);
    const report = session.helperReport;
    if (report ? report.keptTold : this.toldUnreported.has(session.id)) return;
    const named = files?.slice(0, MAX_NAMED_FILES).join(', ');
    const more = files && files.length > MAX_NAMED_FILES ? ` and ${files.length - MAX_NAMED_FILES} more` : '';
    const why = files ? `uncommitted changes in its checkout since it started: ${named}${more}` : 'Helm cannot tell whether its checkout has unsaved work';
    const state = report ? 'has reported' : 'has not reported and is idle,';
    const told = await this.deps.tellManager(session, `[Helm] Helper "${session.name}" (${session.id}) ${state} but stays open and keeps its worker slot: ${why}. Close it with session_close when nothing is left to save.`);
    // Only now: a manager that could not be told is told at the next look.
    if (!told) return;
    if (!report) this.toldUnreported.add(session.id);
    else if (this.deps.getSession(session.id)?.helperReport?.at === report.at) this.deps.updateSession(session.id, { helperReport: { ...report, keptTold: true } });
  }
}
