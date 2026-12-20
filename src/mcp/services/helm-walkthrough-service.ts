import { extname } from 'node:path';
import type { WalkthroughManager } from '../../session/walkthrough-manager.js';
import type { AddStep, StartWalkthrough, StepUpdate } from '../../types/walkthrough.js';

export class HelmWalkthroughService {
  constructor(private readonly manager: WalkthroughManager) {}

  start(input: StartWalkthrough) {
    const active = this.manager.getActive();
    if (active) {
      throw new Error(`Session ${active.sessionId} already owns active walkthrough ${active.id}`);
    }
    return { walkthroughId: this.manager.start(input).id };
  }

  get(id?: string) {
    return id === undefined ? this.manager.getActive() : this.manager.get(id);
  }

  private owned(sessionId: string) {
    const active = this.manager.getActive();
    if (!active) throw new Error('No active walkthrough');
    if (active.sessionId !== sessionId) throw new Error('Only the owner session can change this walkthrough');
    return active;
  }

  private async storeFrame(id: string, path: string) {
    const extension = extname(path).toLowerCase();
    if (!['.jpg', '.jpeg', '.png'].includes(extension)) throw new Error('Expected a PNG or JPEG frame path');
    return this.manager.addFrame(id, path, extension === '.png' ? 'image/png' : 'image/jpeg');
  }

  async step(sessionId: string, input: AddStep, framePath?: string) {
    const { id } = this.owned(sessionId);
    if (framePath) input = { ...input, frameAttachmentId: await this.storeFrame(id, framePath) };
    return { stepId: this.manager.addStep(id, input).id };
  }

  async update(sessionId: string, stepId: string, patch: StepUpdate, framePath?: string) {
    const active = this.owned(sessionId);
    if (framePath) {
      if (!active.steps.some(step => step.id === stepId)) throw new Error('Unknown walkthrough step');
      patch = { ...patch, frameAttachmentId: await this.storeFrame(active.id, framePath) };
    }
    return this.manager.updateStep(active.id, stepId, patch);
  }

  followUser(sessionId: string, follow: boolean) {
    return this.manager.followUser(this.owned(sessionId).id, follow);
  }

  end(sessionId: string) {
    return this.manager.end(this.owned(sessionId).id);
  }
}
