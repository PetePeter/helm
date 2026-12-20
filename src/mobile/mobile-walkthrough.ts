import type { IssueDependencies, WalkthroughManager } from '../session/walkthrough-manager.js';
import { recapRows, issueLabel, stepDescription, MAX_STEP_DESCRIPTION, waitingForCase, type Walkthrough, type WalkthroughContext, type WalkthroughStep } from '../types/walkthrough.js';
import { encodeWalkthrough, MAX_ENVELOPE_BYTES, MOBILE_ENVELOPE_VERSION,
  type MobileWalkthroughCommand, type MobileWalkthroughState } from './mobile-envelope.js';

export interface MobileWalkthrough {
  manager: WalkthroughManager;
  issues?: IssueDependencies;
  snapshot?: (content: NonNullable<WalkthroughStep['content']>) => Promise<Electron.NativeImage>;
  image: (path: string) => Electron.NativeImage;
  send: (sessionId: string, text: string, options: {
    senderSessionId: string; senderSessionName: string; walkthrough: WalkthroughContext;
  }) => Promise<{ deliveryStatus: string }>;
}

export function mirror(record: Walkthrough, deps: MobileWalkthrough, snapshot?: Electron.NativeImage,
                       notice?: MobileWalkthroughState['notice']): Buffer {
  const step = record.steps.find(item => item.id === record.userViewedStepId);
  const pending = record.pendingQuestion;
  const recap = step && recapRows(record).find(row => row.original === step || row.demo === step);
  const state: MobileWalkthroughState = {
    v: MOBILE_ENVELOPE_VERSION, t: 'walkthrough_state', walkthroughId: record.id,
    sessionId: record.sessionId, title: record.title.slice(0, 512), status: record.status,
    reviewActions: true,
    question: pending && {
      id: pending.id.slice(0, 160), question: pending.question.slice(0, 512),
      options: pending.options.slice(0, 8).map(option => option.slice(0, 160)),
    },
    frames: step?.frames?.map(({ frameId, label }) => ({ frameId, label: label?.slice(0, 160) })),
    recap: recap && (recap.demo === step ? { before: recap.original.id.slice(0, 160) } : {
      after: recap.demo?.id.slice(0, 160), skipped: recap.original.recapSkipped, canSkip: !recap.demo && !recap.original.recapSkipped,
    }),
    steps: record.steps.map(({ id, label, outcome, verdict }) => ({ id, label: label.slice(0, 160), outcome, verdict })),
    outcome: step?.outcome, verdict: step?.verdict,
    note: step?.note?.slice(0, 4000),
    issues: record.issues?.filter(issue => issue.stepId === step?.id)
      .map(issue => ({ planId: issue.planId, label: issueLabel(issue).slice(0, 512) })),
    layout: record.layout, stepId: step?.id ?? null, index: step?.index ?? 0, count: record.steps.length,
    label: step?.label.slice(0, 512) ?? '',
    description: step && stepDescription(step).slice(0, MAX_STEP_DESCRIPTION),
    caption: step?.captions?.at(-1)?.slice(0, 4000) ?? '',
    liveIndex: record.steps.find(item => item.id === record.liveStepId)?.index ?? 0,
    frozen: !!record.frozen, notice,
    following: !record.frozen && record.userViewedStepId === record.liveStepId,
    queued: record.steps.some(item => item.caseMode === 'queue' && item.outcome === 'pending'),
    waiting: waitingForCase(record),
  };
  // Preserve the current slide and sequential controls even for very long decks.
  if (encodeWalkthrough(state).length > MAX_ENVELOPE_BYTES / 4) delete state.steps;
  const frameId = step?.frameAttachmentId ?? (snapshot && step?.id);
  const frame = !snapshot && frameId && deps.manager.getFrame(record.id, frameId);
  if (!step || !frameId) return encodeWalkthrough(state);
  let image = snapshot ?? (frame ? deps.image(frame.path) : undefined);
  if (!image || image.isEmpty()) return encodeWalkthrough(state);

  // Keep pen coordinates in the source pixel space even when sending a thumbnail.
  const { width, height } = image.getSize();
  const ink = record.annotations?.find(a => a.stepId === step.id && a.frameAttachmentId === frameId);
  if (ink) {
    state.ink = { color: ink.color, strokes: ink.strokes.map(({ tool, points }) => ({ tool, points })) };
    if (encodeWalkthrough(state).length > MAX_ENVELOPE_BYTES / 2) delete state.ink;
  }
  for (let edge = 1600; edge >= 100; edge /= 2) {
    if (Math.max(width, height) > edge) image = image.resize(width >= height ? { width: edge } : { height: edge });
    const base64 = (step.content ? image.toPNG() : image.toJPEG(80)).toString('base64');
    const payload = encodeWalkthrough({ ...state, attachment: { frameId, width, height, mime: step.content ? 'image/png' : 'image/jpeg', base64 } });
    if (payload.length < MAX_ENVELOPE_BYTES) return payload;
  }
  return encodeWalkthrough(state);
}

export function targetsCurrentView(record: Walkthrough, command: MobileWalkthroughCommand): boolean {
  return command.walkthroughId === record.id && record.status !== 'ended' && (record.userViewedStepId ?? null) === command.stepId;
}

export async function control(record: Walkthrough, command: Exclude<MobileWalkthroughCommand, { action: 'comment' }>,
  proxy: string, { manager, send, issues }: MobileWalkthrough,
  reply?: (notice: NonNullable<MobileWalkthroughState['notice']>) => void): Promise<void> {
  const { id, sessionId, steps } = record;
  const { stepId, action } = command;
  if (!targetsCurrentView(record, command)) return;
  switch (action) {
    case 'answer': {
      // Recover the original option only when its displayed prefix is unambiguous.
      const options = record.pendingQuestion?.options.slice(0, 8).filter(option => option.slice(0, 160) === command.text);
      if (options?.length === 1) manager.answer(id, command.questionId, options[0]);
      return;
    }
    case 'frame':
      if (stepId) manager.selectFrame(id, stepId, command.frameId);
      return;
    case 'skip':
      if (stepId) manager.skipRecap(id, stepId);
      return;
    case 'select':
      if (steps.some(step => step.id === command.targetId)) manager.setViewedStep(id, command.targetId, 'mobile');
      return;
    case 'jump': manager.setViewedStep(id, null, 'mobile'); return;
    case 'layout': manager.setLayout(id, command.layout); return;
    case 'back': case 'next': {
      const index = steps.findIndex(step => step.id === stepId);
      const target = steps[index + (action === 'back' ? -1 : 1)];
      if (index >= 0 && target) manager.setViewedStep(id, target.id, 'mobile');
      return;
    }
    case 'stroke': {
      if (!stepId) return;
      const { tool, points } = command.stroke;
      manager.ink(id, stepId, command.frameId, { tool, points: points.map(({ x, y }) => ({ x, y })) }, command.color,
        { author: proxy, strokeId: command.strokeId, offset: command.offset });
      return;
    }
    case 'clear':
      if (stepId) manager.ink(id, stepId, command.frameId, 'clear', undefined, { author: proxy });
      return;
    case 'undo':
      if (!record.frozen) return reply?.('undo_unfrozen');
      if (stepId) manager.ink(id, stepId, command.frameId, 'undo', undefined, { author: proxy });
      return;
    case 'issue': {
      if (!stepId || !issues) return;
      const { push, text, caseStepId } = await manager.fileIssue(id, stepId, command.frameId, command.title, command.text, issues, 'user', command.mode);
      if (push) await send(sessionId, text, {
        senderSessionId: proxy, senderSessionName: proxy, walkthrough: { walkthroughId: id, stepId, kind: command.mode ? 'case' : 'comment', mode: command.mode, caseStepId },
      });
      return;
    }
    default:
      await manager.interject(id, stepId, action, action === 'verdict' || action === 'case' ? command.text : '',
        async (text, walkthrough) => {
          const result = await send(sessionId, text, { senderSessionId: proxy, senderSessionName: proxy, walkthrough });
          if (result.deliveryStatus === 'retry_failed') throw new Error('Walkthrough delivery failed');
        }, action === 'case' ? command.mode : undefined);
  }
}
