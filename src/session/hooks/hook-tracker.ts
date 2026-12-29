/**
 * HookTracker — the first subscriber of HookReceiver's `hook` stream (G3).
 *
 * Hooks report four things the timing fallback can only guess at, and each
 * lands through the producer that already owns it — nothing here invents a new
 * state channel:
 *
 *   working / turn ended  → StateDetector's existing `activity-change` events
 *                           (hooks are a second producer; the dot pipeline,
 *                           flash and every other consumer
 *                           are untouched)
 *   stall (StopFailure)   → SessionManager.updateSession, the single mutation
 *                           choke point; the record is durable (see
 *                           serializeSession's allow-list, invariant 6)
 *   plan progress         → PlanManager.setState on the session's claimed item
 *   PreCompact            → a Helm-composed snapshot artifact + immediate
 *                           handover delivery (replacing the lull heuristic,
 *                           which stays as the fallback for unhooked sessions)
 *
 * A session WITHOUT hooks simply never produces hook events, so none of this
 * runs and its behaviour is exactly what it was before — StateDetector's
 * timing remains the producer of record. Zero behaviour change is the
 * regression suite in tests/state-detector.test.ts.
 *
 * The snapshot is composed BY HELM (see the decided context note "the context
 * save must not depend on the agent"): at PreCompact the agent's context is
 * full and cannot be asked. Everything in the artifact comes from data Helm
 * already holds. The raw transcript is ATTACHED, never inlined; when it is
 * missing or over the attachment cap the summary stands alone — never a
 * truncated attachment.
 *
 * The transcript can be hundreds of MB, so the heavy half of a snapshot is
 * async and streamed: everything Helm-held is captured synchronously at the hook
 * (so the snapshot describes THAT moment), then the log is read once, in chunks,
 * and each chunk is copied to the attachment and fed to the strip — never read
 * whole, never parsed in one go. The log is read only up to the size it had at
 * the hook: the CLI keeps appending, and a compaction's own boundary record
 * must not leak into a "before compaction" copy.
 *
 * Handler failures are swallowed: a throwing tracker must not break the
 * /hooks endpoint (whose no-op 200 is what keeps every CLI session working).
 */

import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import type { EventEmitter } from 'node:events';
import type { HookEvent } from './hook-normaliser.js';
import type { StateDetector } from '../state-detector.js';
import type { SessionManager } from '../manager.js';
import type { PlanManager } from '../plan-manager.js';
import type { HandoverDelivery } from '../handover-delivery.js';
import type { ArtifactManager } from '../artifact-manager.js';
import type { ArtifactAttachmentManager, StreamedAttachment } from '../artifact-attachment-manager.js';
import { MAX_ATTACHMENT_BYTES } from '../artifact-attachment-manager.js';
import { CooperativeSlicer, readFileChunks, stripTranscriptChunks } from '../transcript-strip.js';
import { promptSubmitSignal, type PromptSubmitSignal } from '../prompt-submit-signal.js';
import { unsentInput } from '../unsent-input.js';
import { logger } from '../../utils/logger.js';

/** Tools whose use means files are actually being changed (not just read). */
export const EDIT_TOOL_PATTERN = /(edit|write|apply.?patch|create_file|str_replace)/i;

/** toolInput keys whose string values are touched file paths. */
const FILE_INPUT_KEYS = ['file_path', 'notebook_path', 'filePath', 'notebookPath', 'path'];

/**
 * Where a StopFailure payload says why the turn died. Claude documents an
 * error-type matcher (rate_limit, overloaded, …); the exact payload field is
 * read defensively across the plausible spellings, with an honest fallback.
 */
const STALL_REASON_KEYS = ['error', 'error_type', 'errorType', 'reason', 'message'];

export const SNAPSHOT_TITLE = 'Compaction snapshot';
/** Older snapshots (and their transcript attachments) are pruned past this. */
export const MAX_COMPACT_SNAPSHOTS = 3;

/** Ephemeral per-session facts accumulated from hook events. Never persisted —
 *  they only exist to compose the PreCompact snapshot. */
interface SessionFacts {
  /** UserPromptSubmit count since the last SessionStart. */
  turns: number;
  /** toolName → uses, since the last SessionStart. */
  toolCounts: Map<string, number>;
  /** Distinct file paths touched by tools, since the last SessionStart. */
  filesTouched: Set<string>;
}

/** The slice of NotificationManager the tracker needs — the grab-the-user flash. */
type FlashSink = (sessionId: string) => unknown;

export interface HookTrackerDeps {
  stateDetector: StateDetector;
  sessionManager: SessionManager;
  planManager: PlanManager;
  /** Normally `notificationManager.flashAttention.bind(notificationManager)`. */
  flashAttention: FlashSink;
  handoverDelivery: Pick<HandoverDelivery, 'deliverFromPreCompact' | 'peek'>;
  artifactManager: Pick<ArtifactManager, 'create' | 'pruneKind'>;
  artifactAttachments: Pick<ArtifactAttachmentManager, 'beginStreamedAttachment' | 'deleteForArtifact'>;
  /** A turn of the session's own agent finished (Stop). */
  onTurnEnded?: (sessionId: string) => void;
  /** A real tool invocation proves agent work, even when the prompt was system-originated. */
  onTurnWorking?: (sessionId: string) => void;
  now?: () => number;
  /** Overridable for tests; production uses the process-wide signal. */
  promptSubmitSignal?: PromptSubmitSignal;
  /** Transcript read/copy chunk size. Tests shrink it to exercise chunk boundaries. */
  transcriptChunkBytes?: number;
}

export interface PreCompactSnapshotInput {
  sessionName: string;
  trigger?: string;
  turns: number;
  /** Wall-clock age of the session, when known. */
  ageMs?: number;
  plan: { title: string; status: string } | null;
  toolCounts: Array<[string, number]>;
  filesTouched: string[];
  pendingHandover?: string;
  transcriptAttached: boolean;
  /** The transcript stripped to markdown (as Quick Compact does), when readable. */
  transcript?: string;
}

/** The one line of the stall record a cleared stall leaves behind. */
export type StallRecord = { at: number; reason: string };

export class HookTracker {
  private readonly facts = new Map<string, SessionFacts>();
  private receiver: EventEmitter | null = null;
  private readonly now: () => number;
  private readonly submitSignal: PromptSubmitSignal;
  /** Snapshots run one at a time: each holds a parsed transcript, and N workers compacting at once must not hold N. */
  private snapshotQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly deps: HookTrackerDeps) {
    this.now = deps.now ?? Date.now;
    this.submitSignal = deps.promptSubmitSignal ?? promptSubmitSignal;
  }

  /** Subscribe to the receiver's hook stream and session teardown. */
  watch(receiver: EventEmitter): void {
    this.receiver = receiver;
    receiver.on('hook', this.handle);
    this.deps.sessionManager.on('session:removed', this.onSessionRemoved);
  }

  dispose(): void {
    this.disposed = true;
    this.receiver?.off('hook', this.handle);
    this.deps.sessionManager.off('session:removed', this.onSessionRemoved);
    this.facts.clear();
  }

  /**
   * One normalised hook event. Never throws: the /hooks reply is what the CLI
   * blocks on, and a tracker bug must not turn into a dead hook transport.
   */
  handle = (event: HookEvent): void => {
    try {
      this.dispatch(event);
    } catch (error) {
      logger.warn(`[HookTracker] Swallowed a handler failure for ${event.event}: ${String(error)}`);
    }
  };

  private dispatch(event: HookEvent): void {
    const sessionId = event.helmSessionId;
    // Uncorrelated (Helm did not spawn this CLI) or already closed — untouched.
    if (!sessionId || !this.deps.sessionManager.hasSession(sessionId)) return;

    // A hook event proves the session is hooked, whatever the disk check said.
    this.deps.stateDetector.setHooked(sessionId, true);
    if (!this.deps.sessionManager.getSession(sessionId)?.hooked) this.deps.sessionManager.updateSession(sessionId, { hooked: true });
    this.submitSignal.observe(sessionId);

    this.recordThreadId(sessionId, event.cliSessionId);
    this.recordTranscriptPath(sessionId, event.transcriptPath);

    switch (event.event) {
      case 'SessionStart':
        // A fresh (or resumed) session: facts reset, stale stall irrelevant.
        this.facts.set(sessionId, { turns: 0, toolCounts: new Map(), filesTouched: new Set() });
        this.touchCache(sessionId, event.event);
        this.clearStall(sessionId);
        // A clear or a compaction can come in the middle of the work.
        if (!['clear', 'compact'].includes(event.source?.toLowerCase() ?? '')) this.setResumedIdle(sessionId, true);
        break;

      case 'UserPromptSubmit':
        this.setResumedIdle(sessionId, false);
        this.getOrCreateFacts(sessionId).turns++;
        this.submitSignal.record(sessionId, this.now());
        unsentInput.clear(sessionId);
        this.touchCache(sessionId, event.event);
        this.clearStall(sessionId);
        // New work for a factory helper: its earlier report no longer says it is done.
        if (this.deps.sessionManager.getSession(sessionId)?.helperReport) this.deps.sessionManager.updateSession(sessionId, { helperReport: undefined });
        break;

      case 'PreToolUse':
        this.setResumedIdle(sessionId, false);
        this.touchCache(sessionId, event.event);
        this.clearStall(sessionId);
        this.deps.onTurnWorking?.(sessionId);
        break;

      case 'PostToolUse':
        this.setResumedIdle(sessionId, false);
        this.recordToolUse(sessionId, event);
        this.touchCache(sessionId, event.event);
        this.clearStall(sessionId);
        this.advancePlanOnEdit(sessionId, event.toolName);
        this.deps.onTurnWorking?.(sessionId);
        break;

      case 'Stop':
        this.deps.stateDetector.markHookTurnEnded(sessionId, 'hook Stop');
        this.clearStall(sessionId);
        this.deps.flashAttention(sessionId);
        this.settlePlanOnStop(sessionId);
        this.deps.onTurnEnded?.(sessionId);
        break;

      case 'StopFailure':
        // The turn ended, just badly: blue, like Stop.
        this.deps.stateDetector.markHookTurnEnded(sessionId, 'hook StopFailure');
        this.reportStall(sessionId, event);
        break;

      case 'PreCompact':
        // Snapshot BEFORE delivery: peek() must still see the pending note. The
        // Helm-held half is captured synchronously inside snapshot(); only the
        // transcript streaming continues after this returns.
        void this.snapshot(sessionId, event.trigger, event.transcriptPath);
        this.deps.handoverDelivery.deliverFromPreCompact(sessionId);
        this.deps.sessionManager.updateSession(sessionId, { lastCliCompactAt: this.now() });
        this.touchCache(sessionId, event.event);
        break;

      default:
        // SessionEnd-style noise and subagent events: observed, not acted on.
        break;
    }
  }

  /**
   * The prompt-cache timer counts from lastPromptAt. Any context mutation —
   * a prompt, a tool call or result, a start/resume/clear (SessionStart), or a
   * compaction — rewrites the cache, so each restarts it and greens the dot.
   * For a hooked session these are the ONLY timer restarts (Stop is not one).
   */
  private touchCache(sessionId: string, event: string): void {
    this.deps.sessionManager.updateSession(sessionId, { lastPromptAt: this.now() });
    this.deps.stateDetector.markHookActivity(sessionId, `hook ${event}`);
  }

  /** Written only when it changes: a tool hook comes with every call. */
  private setResumedIdle(sessionId: string, idle: boolean): void {
    if ((this.deps.sessionManager.getSession(sessionId)?.resumedIdle ?? false) === idle) return;
    this.deps.sessionManager.updateSession(sessionId, { resumedIdle: idle || undefined });
  }

  /**
   * The CLI's own thread id, from any event that carries one. Newest wins —
   * codex /new and /clear start a new thread. Durable (resume depends on it),
   * so it only writes when the id actually changes.
   */
  private recordThreadId(sessionId: string, cliThreadId: string | undefined): void {
    if (!cliThreadId) return;
    if (this.deps.sessionManager.getSession(sessionId)?.cliThreadId === cliThreadId) return;
    this.deps.sessionManager.updateSession(sessionId, { cliThreadId });
  }

  private recordTranscriptPath(sessionId: string, transcriptPath: string | undefined): void {
    if (!transcriptPath) return;
    if (this.deps.sessionManager.getSession(sessionId)?.cliTranscriptPath === transcriptPath) return;
    logger.info(`[HookTracker] Transcript for ${sessionId} → ${transcriptPath} (exists=${existsSync(transcriptPath)})`);
    this.deps.sessionManager.updateSession(sessionId, { cliTranscriptPath: transcriptPath });
  }

  private getOrCreateFacts(sessionId: string): SessionFacts {
    let facts = this.facts.get(sessionId);
    if (!facts) {
      facts = { turns: 0, toolCounts: new Map(), filesTouched: new Set() };
      this.facts.set(sessionId, facts);
    }
    return facts;
  }

  private recordToolUse(sessionId: string, event: HookEvent): void {
    const facts = this.getOrCreateFacts(sessionId);
    if (event.toolName) {
      facts.toolCounts.set(event.toolName, (facts.toolCounts.get(event.toolName) ?? 0) + 1);
    }
    for (const key of FILE_INPUT_KEYS) {
      const value = event.toolInput?.[key];
      if (typeof value === 'string' && value.length > 0) facts.filesTouched.add(value);
    }
  }

  private onSessionRemoved = (event: { sessionId: string }): void => {
    this.facts.delete(event.sessionId);
    this.submitSignal.forget(event.sessionId);
    unsentInput.clear(event.sessionId);
  };

  // ---------- stall lifecycle --------------------------------------------

  /** Life sign — any of these proves the stall is over. No-op when unset, so
   *  the per-tool-call firehose never causes persistence churn. */
  private clearStall(sessionId: string): void {
    const session = this.deps.sessionManager.getSession(sessionId);
    if (!session?.hookStall) return;
    this.deps.sessionManager.updateSession(sessionId, { hookStall: undefined });
    logger.info(`[HookTracker] Stall cleared for session ${sessionId}`);
  }

  /**
   * StopFailure: the turn died on an API error — the usage-limit stall,
   * reported as fact rather than guessed from silence. Deliberately NOT a turn
   * end: the dot must not pretend the agent finished. The record is durable so
   * a stall that happened while you were away survives a restart (invariant 6).
   */
  private reportStall(sessionId: string, event: HookEvent): void {
    const reason = stallReason(event);
    const session = this.deps.sessionManager.getSession(sessionId);
    if (session?.hookStall?.reason === reason) {
      // Same stall re-reported — neither re-persist nor re-flash.
      return;
    }
    const record: StallRecord = { at: this.now(), reason };
    this.deps.sessionManager.updateSession(sessionId, { hookStall: record });
    logger.info(`[HookTracker] Stall reported for session ${sessionId}: ${reason}`);
    this.deps.flashAttention(sessionId);
  }

  // ---------- plan progress ------------------------------------------------

  /** An edit under a claimed plan is work in progress: ready → coding. Uses
   *  the claim-aware lookup — a ready item is not yet "active", so the doing
   *  lookup cannot see the claim this transition exists to create. */
  private advancePlanOnEdit(sessionId: string, toolName?: string): void {
    if (!toolName || !EDIT_TOOL_PATTERN.test(toolName)) return;
    if (this.deps.sessionManager.getSession(sessionId)?.factoryId) return;
    const claimed = this.deps.planManager.claimedItemFor(sessionId);
    if (!claimed || claimed.status === 'coding') return;
    if (this.deps.planManager.setState(claimed.id, 'coding')) {
      logger.info(`[HookTracker] Plan "${claimed.title}" (${claimed.humanId}) → coding (edit via ${toolName})`);
    }
  }

  /** A finished turn under a claimed coding plan is work awaiting review. */
  private settlePlanOnStop(sessionId: string): void {
    if (this.deps.sessionManager.getSession(sessionId)?.factoryId) return;
    const claimed = this.deps.planManager.claimedPlanFor(sessionId);
    if (!claimed || claimed.sessionId !== sessionId || claimed.status !== 'coding') return;
    if (this.deps.planManager.setState(claimed.id, 'review')) {
      logger.info(`[HookTracker] Plan "${claimed.title}" (${claimed.humanId}) → review (turn ended)`);
    }
  }

  // ---------- PreCompact snapshot ------------------------------------------

  /**
   * Compose the "Compaction snapshot" artifact. PreCompact calls it for a CLI
   * compaction; Quick Compact calls it before its /clear, which fires no
   * PreCompact. The transcript defaults to the one hooks last reported.
   *
   * Returns once the snapshot is stored; it never rejects (a failed snapshot is
   * logged, and the hook it rode in on must not notice). Callers that do not
   * need to wait should not: the work is paced so it never blocks the main thread.
   */
  snapshot(sessionId: string, trigger?: string, transcriptPath?: string): Promise<void> {
    const session = this.deps.sessionManager.getSession(sessionId);
    if (!session) return Promise.resolve();

    const facts = this.getOrCreateFacts(sessionId);
    // The snapshot carries the claim whatever its status — a ready item the
    // session claimed is exactly what post-compaction context needs.
    const claimed = this.deps.planManager.claimedItemFor(sessionId);
    // Everything Helm-held is read NOW, before the first await: a SessionStart
    // (resetting the facts) or delivery (consuming the note) may land while the
    // transcript streams, and the snapshot must describe the moment of the hook.
    const captured: CapturedFacts = {
      sessionName: session.name,
      trigger,
      turns: facts.turns,
      ageMs: session.createdAt !== undefined ? Math.max(0, this.now() - session.createdAt) : undefined,
      plan: claimed ? { title: claimed.title, status: claimed.status } : null,
      toolCounts: [...facts.toolCounts.entries()],
      filesTouched: [...facts.filesTouched],
      pendingHandover: this.deps.handoverDelivery.peek(sessionId),
    };
    const path = transcriptPath ?? session.cliTranscriptPath;
    const bytes = path ? transcriptSize(path, sessionId) : undefined;

    const run = this.snapshotQueue
      .then(() => this.composeSnapshot(sessionId, captured, path, bytes))
      .catch((error: unknown): void => { logger.warn(`[HookTracker] Snapshot for ${sessionId} failed: ${String(error)}`); });
    this.snapshotQueue = run;
    return run;
  }

  /** Resolves when every snapshot requested so far has been stored (or has failed). */
  settled(): Promise<void> {
    return this.snapshotQueue;
  }

  private async composeSnapshot(
    sessionId: string,
    captured: CapturedFacts,
    path: string | undefined,
    bytes: number | undefined,
  ): Promise<void> {
    // The attachment must exist BEFORE the artifact: the manager documents that
    // a pre-minted id lets version 1 be born holding real content.
    const artifactId = randomUUID();
    const { transcript, attached } = path !== undefined && bytes !== undefined
      ? await this.streamTranscript(artifactId, path, bytes, sessionId)
      : { transcript: undefined, attached: false };

    // The session may have been closed, or the profile torn down, while the
    // log streamed; an artifact created now would be an orphan nothing clears.
    if (this.disposed || !this.deps.sessionManager.hasSession(sessionId)) {
      if (attached) this.deps.artifactAttachments.deleteForArtifact(artifactId);
      logger.info(`[HookTracker] Snapshot for ${captured.sessionName} dropped: session closed while composing`);
      return;
    }

    const content = composePreCompactSnapshot({ ...captured, transcriptAttached: attached, transcript });
    // Persisting is write-behind, so create + prune cost one coalesced write.
    this.deps.artifactManager.create(sessionId, SNAPSHOT_TITLE, 'compact', content, undefined, artifactId);
    this.deps.artifactManager.pruneKind(sessionId, 'compact', MAX_COMPACT_SNAPSHOTS);
    logger.info(
      `[HookTracker] PreCompact snapshot composed for ${captured.sessionName}` +
        ` (trigger: ${captured.trigger ?? 'unknown'}, transcript ${attached ? 'attached' : 'absent'})`,
    );
  }

  /**
   * One pass over the log: each chunk is copied to the attachment (the lossless
   * copy) and fed to the strip (the readable one in the body), so the two are
   * the same bytes. Over the attachment cap there is no copy and the body says
   * so (no silent loss). A copy that fails costs the attachment, never the
   * strip; a read that fails costs both.
   */
  private async streamTranscript(
    artifactId: string,
    path: string,
    bytes: number,
    sessionId: string,
  ): Promise<{ transcript?: string; attached: boolean }> {
    let sink: StreamedAttachment | undefined;
    if (bytes > MAX_ATTACHMENT_BYTES) {
      logger.warn(
        `[HookTracker] Transcript for ${sessionId} is ${bytes} bytes — over the ${MAX_ATTACHMENT_BYTES}` +
          ` attachment cap; snapshot inlines it without the attachment`,
      );
    } else {
      sink = await this.openAttachment(artifactId, sessionId);
    }

    const failCopy = async (error: unknown): Promise<void> => {
      logger.warn(`[HookTracker] Could not attach transcript for ${sessionId}: ${String(error)}`);
      const failed = sink;
      sink = undefined;
      await failed?.abort();
    };
    const chunkBytes = this.deps.transcriptChunkBytes;
    const teed = async function* (source: AsyncIterable<Buffer>): AsyncGenerator<Buffer, void, void> {
      for await (const chunk of source) {
        if (sink) await sink.write(chunk).catch(failCopy);
        yield chunk;
      }
    };

    let transcript: string;
    try {
      transcript = await stripTranscriptChunks(teed(readFileChunks(path, bytes, chunkBytes)), new CooperativeSlicer());
    } catch (error) {
      logger.warn(`[HookTracker] Could not read transcript for ${sessionId}: ${String(error)}`);
      await sink?.abort();
      return { attached: false };
    }

    if (!sink) return { transcript, attached: false };
    try {
      await sink.commit();
      return { transcript, attached: true };
    } catch (error) {
      await failCopy(error);
      return { transcript, attached: false };
    }
  }

  private async openAttachment(artifactId: string, sessionId: string): Promise<StreamedAttachment | undefined> {
    try {
      return await this.deps.artifactAttachments.beginStreamedAttachment(artifactId, {
        filename: 'transcript.jsonl',
        contentType: 'text/plain',
      });
    } catch (error) {
      logger.warn(`[HookTracker] Could not attach transcript for ${sessionId}: ${String(error)}`);
      return undefined;
    }
  }
}

/** The Helm-held facts a snapshot is composed from, captured at the hook. */
type CapturedFacts = Omit<PreCompactSnapshotInput, 'transcriptAttached' | 'transcript'>;

/** The transcript's size now, or undefined (logged) when it is missing or unreadable. */
function transcriptSize(transcriptPath: string, sessionId: string): number | undefined {
  try {
    if (existsSync(transcriptPath)) return statSync(transcriptPath).size;
    logger.warn(`[HookTracker] Transcript for ${sessionId} not found at ${transcriptPath} — snapshot keeps the summary alone`);
  } catch (error) {
    logger.warn(`[HookTracker] Could not read transcript for ${sessionId}: ${String(error)}`);
  }
  return undefined;
}

/** Read the failure reason defensively — see STALL_REASON_KEYS. */
function stallReason(event: HookEvent): string {
  for (const key of STALL_REASON_KEYS) {
    const value = event.raw[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return 'API error (reason not reported)';
}

/** Tools sorted by usage (then name) for the snapshot's "Tools run" line. */
function formatToolCounts(toolCounts: Array<[string, number]>): string {
  if (toolCounts.length === 0) return '`none recorded`';
  const sorted = [...toolCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return sorted.map(([name, count]) => `${name} ×${count}`).join(', ');
}

/** Compact wall-clock duration for the snapshot header. */
function formatAge(ageMs: number | undefined): string {
  if (ageMs === undefined) return '';
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return `${Math.floor(ageMs / 1000)}s`;
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

/**
 * Render the snapshot markdown. Pure — Helm-held facts in, one readable page
 * out. Empties are stated honestly rather than omitted: a reader must be able
 * to tell "no plan" from "the plan section failed to render".
 */
export function composePreCompactSnapshot(input: PreCompactSnapshotInput): string {
  const age = input.ageMs !== undefined ? `; session age ${formatAge(input.ageMs)}` : '';
  const lines: string[] = [
    `# Compaction snapshot — ${input.sessionName}`,
    '',
    `HELM composed this from its own state at the CLI's PreCompact hook — trigger: **${input.trigger ?? 'unknown'}**.`,
    `The agent's context was about to be discarded, so it could not be asked; nothing here needed agent capacity.`,
    input.transcriptAttached
      ? 'The raw CLI transcript is attached to this artifact as `transcript.jsonl`.'
      : 'No transcript was available to attach (this CLI sends none, or it was unreadable).',
    '',
    '## Claimed plan',
    input.plan
      ? `- **${input.plan.title}** — \`${input.plan.status}\``
      : '- none claimed',
    '',
    '## Work since session start',
    `- ${input.turns} turn(s)${age}`,
    `- Tools run: ${formatToolCounts(input.toolCounts)}`,
    `- Files touched: ${input.filesTouched.length > 0 ? input.filesTouched.sort().map(f => `\`${f}\``).join(', ') : '`none recorded`'}`,
  ];

  lines.push('', '## Pending handover note', input.pendingHandover ?? '- No pending handover note');
  // Demote the stripped transcript's role headings so they nest under this section.
  const transcript = input.transcript?.trim();
  lines.push('', '## Transcript', '', transcript ? transcript.replace(/^## /gm, '### ') : '- No transcript to show');
  return lines.join('\n');
}
