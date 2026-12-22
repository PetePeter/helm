import { isDeepStrictEqual } from 'node:util';
import type { Annotation, WalkthroughIssue } from '../types/walkthrough.js';
import type { PlanManager } from './plan-manager.js';
import type { PlanAttachmentManager } from './plan-attachment-manager.js';
import { logger } from '../utils/logger.js';
import { stepDescription, validStepDescription, MAX_ISSUE_TITLE_LENGTH, MAX_STEP_FRAMES, MAX_INK_POINTS, MAX_INK_STROKES, WALKTHROUGH_COMMENT_LIMIT, waitingForCase, recapRows, type CaseMode } from '../types/walkthrough.js';
import { strokeRect } from './walkthrough-flatten.js';
import { validStep, validStroke } from './walkthrough-persistence.js';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { WalkthroughFrameStore } from './walkthrough-frame-store.js';
import type {
  WalkthroughInput, InkStroke, InterjectionKind, AddStep, StartWalkthrough, StepUpdate, Walkthrough, WalkthroughContext, WalkthroughLayout, WalkthroughStatus, WalkthroughStep,
} from '../types/walkthrough.js';

export interface IssueDependencies {
  owner: (sessionId: string) => {
    planManager: Pick<PlanManager, 'createWithType' | 'hardDeleteForRollback'>;
    planAttachmentManager: Pick<PlanAttachmentManager, 'add' | 'delete'>;
  } | null | undefined;
  flatten: (frame: NonNullable<ReturnType<WalkthroughFrameStore['getFrame']>>, annotation: Annotation) => Promise<Buffer>;
}

export interface WalkthroughStore {
  readonly frames: WalkthroughFrameStore;
  load(): Walkthrough[];
  save(records: Walkthrough[]): void;
}

export class WalkthroughManager extends EventEmitter {
  private records: Walkthrough[];

  constructor(private readonly store: WalkthroughStore) {
    super();
    this.records = store.load();
    for (const record of this.records) {
      for (const step of record.steps) {
        if (step.frameAttachmentId) step.frames ??= [{ frameId: step.frameAttachmentId }];
      }
      // Older walkthroughs always presented the last published step.
      record.liveStepId ??= record.steps.at(-1)?.id;
      record.userViewedStepId ??= record.liveStepId;
    }
  }

  issuePlanIds(): string[] {
    return this.records.flatMap(record => record.issues?.map(issue => issue.planId) ?? []);
  }

  updateIssue(planId: string, resolve: () => WalkthroughIssue['status']): boolean {
    const record = this.records.find(item => item.issues?.some(issue => issue.planId === planId));
    if (!record?.issues) return false;
    const status = resolve();
    if (record.issues.some(issue => issue.planId === planId && issue.status === status)) return false;
    const issues = record.issues.map(issue => issue.planId === planId ? { ...issue, status } : issue);
    this.publish({ ...record, issues });
    return true;
  }

  list(): Walkthrough[] {
    return structuredClone(this.records);
  }

  get(id: string): Walkthrough | null {
    return structuredClone(this.records.find(record => record.id === id) ?? null);
  }

  getActive(): Walkthrough | null {
    return structuredClone(this.records.find(record => record.status !== 'ended') ?? null);
  }

  start(input: StartWalkthrough): Walkthrough {
    if (this.getActive()) throw new Error('A walkthrough is already active');
    return this.publish({
      ...input, id: randomUUID(), createdAt: Date.now(), layout: input.layout ?? 'frame', status: 'running', steps: [],
    });
  }

  async addFrame(id: string, source: string | Uint8Array, mime: string): Promise<string> {
    this.editable(id);
    return this.store.frames.addFrame(id, source, mime);
  }

  getFrame(id: string, frameAttachmentId: string) {
    return this.store.frames.getFrame(id, frameAttachmentId);
  }

  private checkFrame(id: string, frameAttachmentId?: string): void {
    if (frameAttachmentId !== undefined && !this.getFrame(id, frameAttachmentId)) {
      throw new Error('Unknown walkthrough frame');
    }
  }

  delete(id: string): void {
    const next = this.records.filter(item => item.id !== id);
    if (next.length === this.records.length) throw new Error('Unknown walkthrough');
    this.store.save(next);
    this.records = next;
    this.store.frames.deleteWalkthrough(id);
    this.cancelWait(id);
    this.emit('walkthrough:deleted', id);
  }

  recapSteps(id: string): WalkthroughStep[] {
    return recapRows(this.requireRecord(id)).filter(({ original, demo }) => !demo && !original.recapSkipped)
      .map(({ original }) => original);
  }

  private requireRecap(record: Walkthrough, stepId: string): WalkthroughStep {
    const row = recapRows(record).find(({ original }) => original.id === stepId);
    if (!row || row.demo || row.original.recapSkipped) throw new Error('No outstanding recap for this step');
    return row.original;
  }

  skipRecap(id: string, stepId: string): Walkthrough {
    const record = this.editable(id);
    this.requireRecap(record, stepId).recapSkipped = true;
    return this.publish(record);
  }

  private requireIssueCasesResolved(record: Walkthrough) {
    const linked = new Set(record.issues?.map(issue => issue.caseStepId));
    if (record.steps.some(step => linked.has(step.id) && step.caseMode === 'wait' && step.outcome === 'pending')) {
      throw new Error('Waiting for a Fix now case outcome');
    }
  }

  addStep(id: string, input: AddStep): WalkthroughStep {
    const record = this.editable(id);
    this.requireIssueCasesResolved(record);
    if (!validStepDescription(input.description)) throw new Error('Invalid walkthrough step description');
    if ('verdict' in input) throw new Error('Reviewer only');
    if (input.recapOf !== undefined) this.requireRecap(record, input.recapOf);
    this.checkFrame(id, input.frameAttachmentId);
    if (input.parentStepId !== undefined && !record.steps.some(step => step.id === input.parentStepId)) {
      throw new Error('Unknown parent step');
    }
    const step: WalkthroughStep = {
      outcome: 'pending', note: '', path: '', intent: '', ...structuredClone(input), id: randomUUID(), index: record.steps.length + 1,
    };
    if (step.frameAttachmentId) step.frames = [{ frameId: step.frameAttachmentId }];
    if (!record.frozen && record.userViewedStepId === record.liveStepId) record.userViewedStepId = step.id;
    record.liveStepId = step.id;
    record.steps.push(step);
    this.publish(record);
    return structuredClone(step);
  }

  async appendFrame(id: string, stepId: string, path: string, mime: string, label?: string) {
    const target = (record: Walkthrough) => {
      const step = record.steps.find(item => item.id === stepId);
      if (!step) throw new Error('Unknown walkthrough step');
      if ((step.frames?.length ?? 0) >= MAX_STEP_FRAMES) throw new Error('Step frame limit reached');
      if (record.frozen && record.userViewedStepId === stepId && !step.frameAttachmentId) throw new Error('Capture pending');
      return step;
    };
    target(this.editable(id));
    const frameId = await this.addFrame(id, path, mime);
    try {
      const record = this.editable(id);
      const step = target(record);
      (step.frames ??= []).push({ frameId, label });
      step.frameAttachmentId ??= frameId;
      this.publish(record);
      return { frameId };
    } catch (error) {
      if (!this.linked(id, frameId)) this.store.frames.deleteFrame(id, frameId);
      throw error;
    }
  }

  async annotationsFor(sessionId: string, stepId: string) {
    const record = this.records.find(r => r.steps.some(s => s.id === stepId));
    if (!record) throw new Error('Unknown walkthrough step');
    if (record.sessionId !== sessionId) throw new Error('Only the owner can export annotations');
    const step = record.steps.find(s => s.id === stepId)!;
    const frames = [];
    for (const frame of step.frames ?? []) {
      const annotation = record.annotations?.find(a => a.stepId === stepId && a.frameAttachmentId === frame.frameId);
      const strokes = annotation?.strokes ?? [];
      const color = annotation?.color;
      const pngPath = await this.store.frames.flatten(record.id, frame.frameId, strokes, color ?? '#000000');
      frames.push({ ...frame, color, strokes, rects: strokes.map(strokeRect), pngPath });
    }
    const comments = record.interjections?.filter(i => i.stepId === stepId && i.kind === 'comment').map(i => i.text) ?? [];
    return structuredClone({ stepId, frameId: step.frameAttachmentId, comment: comments.at(-1) ?? '', comments, frames });
  }

  private linked(id: string, frameId: string) {
    return this.records.find(item => item.id === id)?.steps.some(step => step.frames?.some(f => f.frameId === frameId));
  }

  selectFrame(id: string, stepId: string, frameId: string) {
    const record = this.editable(id);
    const step = record.steps.find(item => item.id === stepId);
    if (record.userViewedStepId !== stepId || !step?.frames?.some(f => f.frameId === frameId)) {
      throw new Error('Unknown frame for viewed step');
    }
    step.frameAttachmentId = frameId;
    delete record.frozen;
    this.publish(record);
  }

  updateStep(id: string, stepId: string, patch: StepUpdate): WalkthroughStep {
    const record = this.editable(id);
    const step = record.steps.find(item => item.id === stepId);
    if (!step) throw new Error('Unknown walkthrough step');
    const allowed = ['label', 'path', 'intent', 'description', 'note', 'outcome', 'content', 'frameAttachmentId', 'seeding', 'suggestedMode'];
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)
      || Object.keys(patch).some(key => !allowed.includes(key)) || !validStep({ ...step, ...patch, frames: undefined })) {
      throw new Error('Invalid walkthrough step patch');
    }
    if (step.caseMode && step.outcome !== 'pending' && patch.outcome === 'pending') {
      throw new Error('Cannot reopen a resolved extra case');
    }
    if (patch.seeding !== undefined && (!step.caseMode || patch.seeding !== false)) {
      throw new Error('Only extra cases can be marked ready');
    }
    this.checkFrame(id, patch.frameAttachmentId);
    const previous = step.frameAttachmentId;
    const wasSeeding = step.seeding;
    if (previous && 'frameAttachmentId' in patch && previous !== patch.frameAttachmentId) {
      if (record.frozen && record.userViewedStepId === stepId) throw new Error('Frame is frozen');
      if (record.annotations) record.annotations = record.annotations.filter(a =>
        a.stepId !== stepId || a.frameAttachmentId !== previous);
    }
    if ('frameAttachmentId' in patch && previous !== patch.frameAttachmentId) {
      const next = patch.frameAttachmentId;
      const frames = step.frames ??= [];
      if (!next) {
        step.frames = frames.filter(f => f.frameId !== previous);
        patch = { ...patch, frameAttachmentId: step.frames[0]?.frameId };
      } else if (!previous) frames.push({ frameId: next });
      else {
        if (frames.some(f => f.frameId === next)) throw new Error('Frame already attached');
        frames.find(f => f.frameId === previous)!.frameId = next;
      }
    }
    Object.assign(step, structuredClone(patch));
    if (step.caseMode && step.outcome !== 'pending') step.seeding = false;
    if (wasSeeding && !step.seeding) {
      if (!record.frozen && (record.userViewedStepId === record.liveStepId || record.userViewedStepId === step.parentStepId)) {
        record.userViewedStepId = step.id;
      }
      record.liveStepId = step.id;
    }
    this.releaseCasePause(record);
    this.publish(record);
    // Publish saves first and can trigger synchronous edits. Check the latest links.
    if (previous && previous !== step.frameAttachmentId &&
        !this.linked(id, previous)) {
      try {
        this.store.frames.deleteFrame(id, previous);
      } catch (error) {
        logger.error(`[Walkthrough] Could not remove replaced frame ${previous}: ${error}`);
      }
    }
    return structuredClone(step);
  }

  narrate(id: string, text: string, stepId?: string) {
    const record = this.editable(id);
    const step = record.steps.find(item => item.id === (stepId ?? record.liveStepId));
    if (!step) throw new Error('Unknown walkthrough step');
    if (!text.trim()) throw new Error('Caption text is required');
    (step.captions ??= []).push(text);
    this.publish(record);
    return { stepId: step.id };
  }

  ask(id: string, question: string, options: string[]) {
    const record = this.editable(id);
    if (record.pendingQuestion) throw new Error('A walkthrough question is already pending');
    const choices = options.map(option => option.trim());
    if (!question.trim() || !choices.length || choices.includes('') || new Set(choices).size !== choices.length) {
      throw new Error('Expected a question and distinct, non-empty options');
    }
    const questionId = randomUUID();
    record.pendingQuestion = { id: questionId, question, options: choices, stepId: record.liveStepId ?? null };
    this.publish(record);
    return { questionId };
  }

  private releaseCasePause(record: Walkthrough) {
    if (record.resumeAfterCases && !waitingForCase(record)) {
      record.status = 'running';
      delete record.resumeAfterCases;
      delete record.followingUser;
    }
  }

  // The sole active walkthrough allows one waiter. Reject overlapping waits; only answers queue FIFO.
  // Reserve an input before notifying listeners,
  // so a reentrant wait cannot also claim a push or another wait's answer.
  private waiter?: { id: string; resolve: (input: WalkthroughInput) => void; reject: (error: Error) => void };

  async waitInput(id: string, timeoutMs = 120_000): Promise<WalkthroughInput | { timeout: true }> {
    const record = this.editable(id);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 120_000) {
      throw new Error('timeoutMs must be an integer from 0 to 120000');
    }
    if (this.waiter) throw new Error('An input wait is already pending');
    // Legacy events without the flag already went through push.
    const queued = record.interjections?.find(item => item.delivered === false && !item.failed);
    if (queued) {
      queued.delivered = true;
      this.publish(record);
      return structuredClone(queued);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = undefined;
        resolve({ timeout: true });
      }, timeoutMs);
      this.waiter = {
        id,
        resolve: input => { clearTimeout(timer); resolve(input); },
        reject: error => { clearTimeout(timer); reject(error); },
      };
    });
  }

  private cancelWait(id: string) {
    if (this.waiter?.id !== id) return;
    this.waiter.reject(new Error('Walkthrough has ended'));
    this.waiter = undefined;
  }

  answer(id: string, questionId: string, option: string) {
    const record = this.editable(id);
    const pending = record.pendingQuestion;
    if (!pending || pending.id !== questionId) throw new Error('Stale walkthrough question');
    if (!pending.options.includes(option)) throw new Error('Invalid answer option');
    delete record.pendingQuestion;
    this.recordInput(record, { kind: 'answer', questionId, stepId: pending.stepId, text: option, at: Date.now() });
  }

  private recordInput(record: Walkthrough, input: WalkthroughInput) {
    const waiter = this.waiter?.id === record.id ? this.waiter : undefined;
    const push = !waiter && input.kind !== 'answer';
    input.delivered = !!waiter || push;
    (record.interjections ??= []).push(input);
    this.publish(record, waiter ? input : undefined);
    return push;
  }

  private readonly pendingControls = new Map<string, { statusChanged: boolean }>();

  private addCase(record: Walkthrough, parent: WalkthroughStep, text: string, mode: CaseMode) {
    const caseStepId = randomUUID();
    record.steps.push({
      id: caseStepId, parentStepId: parent.id, index: record.steps.length + 1,
      label: text.trim(), path: parent.path, intent: parent.intent, description: parent.description,
      note: '', outcome: 'pending', seeding: true, caseMode: mode,
    });
    if (mode === 'wait' && record.status === 'running') {
      record.resumeAfterCases = true;
      record.status = 'paused';
    }
    return caseStepId;
  }

  async interject(id: string, stepId: string | null, kind: InterjectionKind, input: string,
    deliver: (text: string, context: WalkthroughContext) => Promise<void>, mode?: CaseMode) {
    const record = this.editable(id);
    if (kind !== 'verdict' && stepId !== (record.userViewedStepId ?? record.liveStepId ?? null)) throw new Error('Step is no longer viewed');
    const control = kind !== 'verdict' && kind !== 'comment' && kind !== 'issue';
    if (control && this.pendingControls.has(id)) throw new Error('Walkthrough control already pending');
    const { status, followingUser } = record;
    let text: string;
    let caseStepId: string | undefined;
    if (kind === 'verdict') {
      const target = record.steps.find(step => step.id === stepId);
      if (!target || (input !== 'pass' && input !== 'fail' && input !== 'reset')) throw new Error('Invalid verdict');
      if (input === 'reset') delete target.verdict;
      else target.verdict = input;
      text = 'Reviewer verdict: ' + input;
    } else if (kind === 'comment' || kind === 'issue' || kind === 'case') {
      if (typeof input !== 'string' || !input.trim()) throw new Error('Empty walkthrough comment');
      if (input.length > WALKTHROUGH_COMMENT_LIMIT) throw new Error(`Comment exceeds ${WALKTHROUGH_COMMENT_LIMIT} characters`);
      text = input;
      if (kind === 'case') {
        const parent = record.steps.find(step => step.id === stepId);
        if (!parent || (mode !== 'wait' && mode !== 'queue')) throw new Error('Invalid extra case');
        caseStepId = this.addCase(record, parent, text, mode);
      }
    } else if (kind === 'pause' && record.status === 'running') {
      record.status = 'paused';
      text = 'Pause the walkthrough and wait for Resume.';
    } else if (kind === 'resume' && record.status === 'paused') {
      if (waitingForCase(record)) throw new Error('Waiting for an extra case outcome');
      record.status = 'running';
      delete record.followingUser;
      text = 'Resume the walkthrough.';
    } else {
      throw new Error('Invalid walkthrough interjection');
    }
    const context = { kind, stepId, ...(caseStepId ? { caseStepId, mode } : {}) };
    const event = { ...context, text, at: Date.now() };
    const index = record.interjections?.length ?? 0;
    const pending = { statusChanged: false };
    if (control) this.pendingControls.set(id, pending);
    let pushing = false;
    try {
      pushing = this.recordInput(record, event);
      if (pushing) await deliver(text, { walkthroughId: id, ...context });
    } catch (error) {
      // Re-read after delivery so new steps, seeks and concurrent comments survive.
      const latest = this.get(id);
      const failed = latest?.interjections?.[index];
      if (latest && latest.status !== 'ended' && failed) {
        // Push reserves the input before publish. Hand it to a late waiter only
        // after push fails, so a successful push can never be delivered twice.
        if (pushing && this.waiter?.id === id) {
          this.publish(latest, failed);
          return;
        }
        failed.failed = true;
        failed.delivered = false;
        if (caseStepId && latest.steps.find(step => step.id === caseStepId)?.outcome === 'pending') {
          latest.steps = latest.steps.filter(step => step.id !== caseStepId);
          latest.steps.forEach((step, i) => { step.index = i + 1; });
          if (latest.userViewedStepId === caseStepId) latest.userViewedStepId = stepId ?? undefined;
          if (latest.liveStepId === caseStepId) latest.liveStepId = record.liveStepId;
          this.releaseCasePause(latest);
        } else if (!caseStepId && control && !pending.statusChanged && latest.status === record.status &&
                   !waitingForCase(latest)) {
          latest.status = status;
          if (followingUser === undefined) delete latest.followingUser;
          else latest.followingUser = followingUser;
        }
        this.publish(latest);
      }
      throw error;
    } finally {
      if (control) this.pendingControls.delete(id);
    }
  }

  setStatus(id: string, status: WalkthroughStatus): Walkthrough {
    const record = this.editable(id);
    if (status === 'ended') delete record.pendingQuestion;
    if (status === 'running' && waitingForCase(record)) throw new Error('Waiting for an extra case outcome');
    if (status === 'paused') delete record.resumeAfterCases;
    if (status !== 'paused') delete record.followingUser;
    const updated = this.publish({ ...record, status });
    // An explicit decision supersedes an optimistic control even if the status cycles back.
    const pending = this.pendingControls.get(record.id);
    if (pending) pending.statusChanged = true;
    return updated;
  }

  setViewedStep(id: string, stepId: string | null, source: 'desktop' | 'mobile' = 'desktop'): Walkthrough {
    const record = this.requireRecord(id);
    // Resolve jump-to-live here in case another step arrived during IPC.
    const target = stepId === null ? record.liveStepId : stepId;
    if (!record.steps.some(step => step.id === target)) throw new Error('Unknown walkthrough step');
    delete record.frozen;
    record.userViewedStepId = target;
    if (source === 'desktop' && record.status === 'paused' && record.followingUser) record.liveStepId = target;
    return this.publish(record);
  }

  async captureContent(id: string, stepId: string, capture: () => Promise<Buffer>): Promise<string> {
    const record = this.editable(id);
    const step = record.steps.find(item => item.id === stepId);
    if (!step?.content || step.frameAttachmentId || record.userViewedStepId !== stepId) {
      throw new Error('Expected a viewed content-only step');
    }
    this.publish({ ...record, frozen: true });
    let frameId: string | undefined;
    try {
      const png = await capture();
      frameId = await this.addFrame(id, png, 'image/png');
      const latest = this.editable(id);
      const viewed = latest.steps.find(item => item.id === stepId);
      if (!latest.frozen || latest.userViewedStepId !== stepId || viewed?.frameAttachmentId ||
          viewed?.content?.format !== step.content.format || viewed.content.body !== step.content.body) {
        throw new Error('The viewed content changed');
      }
      viewed.frameAttachmentId = frameId;
      viewed.frames = [{ frameId }];
      this.publish(latest);
      return frameId;
    } catch (error) {
      const current = this.get(id);
      const attached = current?.steps.find(item => item.id === stepId)?.frameAttachmentId;
      if (frameId && attached !== frameId) this.store.frames.deleteFrame(id, frameId);
      if (current?.status !== 'ended' && current?.frozen && current.userViewedStepId === stepId && !attached) {
        delete current.frozen;
        this.publish(current);
      }
      throw error;
    }
  }

  private readonly filing = new Set<string>();

  async fileIssue(id: string, stepId: string, frameId: string | undefined, title: string, comment: string,
                  { owner, flatten }: IssueDependencies, author: 'user' | 'agent' = 'user', mode?: CaseMode): Promise<{ caseStepId?: string; issue: WalkthroughIssue; push: boolean; text: string }> {
    if (typeof title !== 'string' || !title.trim() || title.length > MAX_ISSUE_TITLE_LENGTH || /[\r\n]/.test(title)) throw new Error('Invalid issue title');
    if (typeof comment !== 'string' || comment.length > WALKTHROUGH_COMMENT_LIMIT) throw new Error('Invalid issue comment');
    if (mode !== undefined && (author !== 'user' || !['wait', 'queue'].includes(mode) || !comment.trim())) {
      throw new Error('Invalid issue mode or detail');
    }
    if (this.filing.has(id)) throw new Error('Already filing an issue');
    const snapshot = () => {
      // editable returns a deep copy. Keep issue, step and input changes on that draft until save succeeds.
      const record = this.editable(id);
      const step = record.steps.find(s => s.id === stepId);
      const ink = record.annotations?.find(a => a.stepId === stepId && a.frameAttachmentId === frameId);
      if (author === 'agent') {
        if (!step) throw new Error('Unknown step');
        if (frameId !== undefined && !step.frames?.some(f => f.frameId === frameId)) {
          throw new Error('Frame does not belong to this step');
        }
      } else if (!frameId || record.userViewedStepId !== stepId || !step || step.frameAttachmentId !== frameId ||
          (!mode && (!record.frozen || !ink?.strokes.length))) {
        throw new Error('The annotated frame changed');
      }
      return { record, step, ink };
    };
    const before = snapshot();
    const frame = frameId === undefined ? undefined : this.getFrame(id, frameId);
    if (frameId !== undefined && !frame) throw new Error('Unknown frame');
    this.filing.add(id);
    try {
      const content = frame && frameId ? await flatten(frame, before.ink ?? {
        stepId, frameAttachmentId: frameId, strokes: [], color: '#000000',
      }) : undefined;
      const { record, step, ink } = snapshot();
      if (!isDeepStrictEqual(before.ink, ink) || !isDeepStrictEqual(before.step, step)) throw new Error('Step or ink changed');
      const runtime = owner(record.sessionId);
      if (!runtime) throw new Error('Unknown session');
      const { planManager, planAttachmentManager } = runtime;
      const description = [
        '## Problem Statement', comment.trim() || title.trim(),
        '## User POV', record.title, 'Step ' + step.index + ' · ' + step.label, stepDescription(step),
        'Reported by: ' + author,
        'Frame: ' + (step.frames?.find(f => f.frameId === frameId)?.label || frameId || 'no frame'),
        mode ? 'Agent outcome: ' + step.outcome : 'Outcome: fail (previously ' + step.outcome + ')', step.note,
        '## Done Statement', 'The step works as intended and the reported issue is resolved.',
        '## Files / Classes Affected', 'To be determined during investigation.',
        '## TDD Suggestions', content ? 'Reproduce the failure shown in walkthrough.png and add a regression test.' : 'Reproduce the recorded path and add a regression test.',
        '## Acceptance Criteria', 'Repeat the recorded path and verify the intended result.',
      ].join('\n');
      const plan = planManager.createWithType(record.targetDir, title.trim(), description, 'bug');
      let attachmentId: string | undefined;
      try {
        if (content) attachmentId = planAttachmentManager.add(plan.id, { filename: 'walkthrough.png', content, contentType: 'image/png' }).id;
        const issue: WalkthroughIssue = { author, title: title.trim(), detail: comment.trim(), planId: plan.id, humanId: plan.humanId, stepId, status: 'investigating' };
        (record.issues ??= []).push(issue);
        if (mode) {
          const text = (mode === 'wait'
            ? 'Fix and re-demo this case now, even while paused, without waiting for Resume. '
              + 'Record the case outcome with walkthrough_step_update. If still paused afterward, wait for Resume before advancing.'
            : 'Queued for later') +
            ' · ' + (issue.humanId ?? issue.planId) + ' · ' + comment.trim();
          const caseStepId = this.addCase(record, step, title, mode);
          issue.caseStepId = caseStepId;
          const push = this.recordInput(record, { kind: 'case', stepId, caseStepId, mode, text, at: Date.now() });
          return { issue, push, text, caseStepId };
        }
        step.outcome = 'fail';
        if (step.caseMode) step.seeding = false;
        this.releaseCasePause(record);
        if (author === 'agent') {
          this.publish(record);
          return { issue, push: false, text: '' };
        }
        delete record.frozen;
        record.userViewedStepId = record.liveStepId;
        const text = 'Investigate walkthrough bug ' + (issue.humanId ?? issue.planId)
          + ' and its annotated attachment. Continue the walkthrough.';
        const push = this.recordInput(record, { kind: 'comment', stepId, text, at: Date.now() });
        return { issue, push, text };
      } catch (error) {
        if (attachmentId) planAttachmentManager.delete(plan.id, attachmentId);
        planManager.hardDeleteForRollback(plan.id);
        throw error;
      }
    } finally {
      this.filing.delete(id);
    }
  }

  freeze(id: string, stepId: string, frameId: string): void {
    const record = this.editable(id);
    const step = record.steps.find(item => item.id === stepId);
    if (!step || record.userViewedStepId !== stepId || !frameId || step.frameAttachmentId !== frameId) {
      throw new Error('The viewed frame changed');
    }
    if (!record.frozen) this.publish({ ...record, frozen: true });
  }

  ink(id: string, stepId: string, frameId: string, action: InkStroke | 'undo' | 'clear', color?: string,
      remote?: { author: string; strokeId?: string; offset?: number }): void {
    const record = this.editable(id);
    if ((action !== 'clear' && !record.frozen && (!remote || action === 'undo')) || record.userViewedStepId !== stepId ||
        !frameId || record.steps.find(step => step.id === stepId)?.frameAttachmentId !== frameId) {
      throw new Error('The frozen frame changed');
    }
    const annotations = record.annotations ??= [];
    let annotation = annotations.find(a => a.stepId === stepId && a.frameAttachmentId === frameId);
    if (action === 'clear') {
      if (!annotation) return;
      annotation.strokes = annotation.strokes.filter(stroke => stroke.author !== remote?.author);
    } else if (action === 'undo') {
      if (!annotation) return;
      const index = annotation.strokes.map(s => s.author).lastIndexOf(remote?.author);
      if (index < 0) return;
      annotation.strokes.splice(index, 1);
    } else {
      if (!validStroke(action) || typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) {
        throw new Error('Invalid ink');
      }
      // A gesture may span many packets, interleaved with another author's edits.
      const prior = remote?.strokeId && annotation?.strokes.find(s =>
        s.author === remote.author && s.strokeId === remote.strokeId);
      if (prior) {
        if (!record.frozen || prior.points.length !== remote?.offset || prior.points.length + action.points.length > MAX_INK_POINTS) {
          throw new Error('Invalid stroke continuation');
        }
        prior.points.push(...structuredClone(action.points));
        this.publish(record);
        return;
      }
      if (remote?.offset) throw new Error('Unknown stroke');
      if (annotation && annotation.strokes.length >= MAX_INK_STROKES) throw new Error('Ink stroke limit reached');
      if (!annotation) {
        annotation = { stepId, frameAttachmentId: frameId, color, strokes: [] };
        annotations.push(annotation);
      }
      const stroke: InkStroke = { tool: action.tool, points: structuredClone(action.points) };
      if (remote) {
        record.frozen = true;
        stroke.author = remote.author;
        if (remote.strokeId) stroke.strokeId = remote.strokeId;
      }
      annotation.strokes.push(stroke);
    }
    this.publish(record);
  }

  followUser(id: string, follow: boolean): Walkthrough {
    const record = this.editable(id);
    if (record.status !== 'paused') throw new Error('Walkthrough must be paused');
    if (typeof follow !== 'boolean') throw new Error('follow must be a boolean');
    record.followingUser = follow;
    if (follow) record.liveStepId = record.userViewedStepId;
    return this.publish(record);
  }

  setLayout(id: string, layout: WalkthroughLayout): Walkthrough {
    return this.publish({ ...this.editable(id), layout });
  }

  end(id: string): Walkthrough {
    this.requireIssueCasesResolved(this.requireRecord(id));
    if (this.recapSteps(id).length) throw new Error('Outstanding recap steps. Call walkthrough_recap and re-demo each step or ask the user to skip.');
    return this.setStatus(id, 'ended');
  }

  sessionClosed(sessionId: string): void {
    const active = this.getActive();
    if (active?.sessionId === sessionId) this.setStatus(active.id, 'ended');
  }

  private requireRecord(id: string): Walkthrough {
    const record = this.get(id);
    if (!record) throw new Error('Unknown walkthrough');
    return record;
  }

  private editable(id: string): Walkthrough {
    const record = this.requireRecord(id);
    if (record.status === 'ended') throw new Error('Walkthrough has ended');
    return record;
  }

  private publish(record: Walkthrough, waitingInput?: WalkthroughInput): Walkthrough {
    // Seeking through history must not promote an older review above a newer one.
    const next = this.records.slice();
    const index = next.findIndex(item => item.id === record.id);
    if (index < 0) next.unshift(record);
    else next[index] = record;
    this.store.save(next);
    this.records = next;
    if (record.status === 'ended') this.cancelWait(record.id);
    if (waitingInput) {
      this.waiter?.resolve(structuredClone(waitingInput));
      this.waiter = undefined;
    }
    // Storage and memory are already committed. A broken observer must not trigger a plan rollback.
    try {
      this.emit('walkthrough:changed', structuredClone(record));
    } catch (error) {
      logger.error(`[Walkthrough] Change notification failed for ${record.id}: ${error}`);
    }
    return structuredClone(record);
  }
}
