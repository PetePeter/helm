import type { WalkthroughManager } from '../session/walkthrough-manager.js';
import { waitingForCase, type Walkthrough, type WalkthroughContext } from '../types/walkthrough.js';
import { encodeWalkthrough, MAX_ENVELOPE_BYTES, MOBILE_ENVELOPE_VERSION,
  type MobileWalkthroughCommand, type MobileWalkthroughState } from './mobile-envelope.js';

export interface MobileWalkthrough {
  manager: WalkthroughManager;
  image: (path: string) => Electron.NativeImage;
  send: (sessionId: string, text: string, options: {
    senderSessionId: string; senderSessionName: string; walkthrough: WalkthroughContext;
  }) => Promise<{ deliveryStatus: string }>;
}

export function mirror(record: Walkthrough, deps: MobileWalkthrough): Buffer {
  const step = record.steps.find(item => item.id === record.userViewedStepId);
  const state: MobileWalkthroughState = {
    v: MOBILE_ENVELOPE_VERSION, t: 'walkthrough_state', walkthroughId: record.id,
    sessionId: record.sessionId, title: record.title.slice(0, 512), status: record.status,
    layout: record.layout, stepId: step?.id ?? null, index: step?.index ?? 0, count: record.steps.length,
    label: step?.label.slice(0, 512) ?? '', caption: step?.captions?.at(-1)?.slice(0, 4000) ?? '',
    waiting: waitingForCase(record),
  };
  const frameId = step?.frameAttachmentId;
  const frame = frameId && deps.manager.getFrame(record.id, frameId);
  if (!frameId || !frame) return encodeWalkthrough(state);
  let image = deps.image(frame.path);
  if (image.isEmpty()) return encodeWalkthrough(state);

  // Keep pen coordinates in the source pixel space even when sending a thumbnail.
  const { width, height } = image.getSize();
  const ink = record.annotations?.find(a => a.stepId === step.id && a.frameAttachmentId === frameId);
  if (ink) {
    state.ink = { color: ink.color, strokes: ink.strokes };
    if (encodeWalkthrough(state).length > MAX_ENVELOPE_BYTES / 2) delete state.ink;
  }
  for (let edge = 1600; edge >= 100; edge /= 2) {
    if (Math.max(width, height) > edge) image = image.resize(width >= height ? { width: edge } : { height: edge });
    const base64 = image.toJPEG(80).toString('base64');
    const payload = encodeWalkthrough({ ...state, attachment: { frameId, width, height, mime: 'image/jpeg', base64 } });
    if (payload.length < MAX_ENVELOPE_BYTES) return payload;
  }
  return encodeWalkthrough(state);
}

export async function control(record: Walkthrough, command: MobileWalkthroughCommand,
  proxy: string, { manager, send }: MobileWalkthrough): Promise<void> {
  const { id, sessionId, steps } = record;
  const { stepId, action } = command;
  if (record.status === 'ended' || (record.userViewedStepId ?? null) !== stepId) return;
  switch (action) {
    case 'layout': manager.setLayout(id, command.layout); return;
    case 'back': case 'next': {
      const index = steps.findIndex(step => step.id === stepId);
      const target = steps[index + (action === 'back' ? -1 : 1)];
      if (index >= 0 && target) manager.setViewedStep(id, target.id);
      return;
    }
    case 'stroke': {
      if (!stepId) return;
      manager.freeze(id, stepId, command.frameId);
      const { tool, points } = command.stroke;
      manager.ink(id, stepId, command.frameId, { tool, points: points.map(({ x, y }) => ({ x, y })) }, command.color);
      return;
    }
    default:
      await manager.interject(id, stepId, action, action === 'comment' || action === 'case' ? command.text : '',
        async (text, walkthrough) => {
          const result = await send(sessionId, text, { senderSessionId: proxy, senderSessionName: proxy, walkthrough });
          if (result.deliveryStatus === 'retry_failed') throw new Error('Walkthrough delivery failed');
        }, action === 'case' ? command.mode : undefined);
  }
}
