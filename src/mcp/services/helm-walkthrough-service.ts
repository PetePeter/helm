import { renderFramePng } from '../../session/walkthrough-frame-store.js';
import { exportWalkthrough, type WalkthroughRuntime } from '../../session/walkthrough-report.js';
import { realpath } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { readWalkthroughFile } from '../../session/walkthrough-file.js';
import type { WalkthroughManager } from '../../session/walkthrough-manager.js';
import { validStepDescription } from '../../types/walkthrough.js';
import type { AddStep, StartWalkthrough, StepUpdate } from '../../types/walkthrough.js';

function requireInside(root: string, file: string) {
  const local = relative(root, file);
  if (!local || local === '..' || local.startsWith('..' + sep) || isAbsolute(local)) {
    throw new Error('contentPath must be inside targetDir');
  }
}

async function snapshotContent(targetDir: string, path: string, inline: StepUpdate['content']): Promise<NonNullable<StepUpdate['content']>> {
  if (inline) throw new Error('Specify either content or contentPath, not both');
  const extension = extname(path).toLowerCase();
  if (extension !== '.md' && extension !== '.html') throw new Error('Expected a .md or .html contentPath');
  const candidate = resolve(targetDir, path);
  requireInside(targetDir, candidate);
  const file = await realpath(candidate);
  requireInside(await realpath(targetDir), file);
  const bytes = await readWalkthroughFile(file, 1024 * 1024, 'content');
  const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return { format: extension === '.md' ? 'md' : 'html', body };
}

export class HelmWalkthroughService {
  constructor(private readonly manager: WalkthroughManager, private readonly runtime?: () => WalkthroughRuntime) {}

  async issueFile(sessionId: string, stepId: string, title: string, detail: string, frameId?: string) {
    const active = this.owned(sessionId);
    const step = active.steps.find(item => item.id === stepId);
    const { issue } = await this.manager.fileIssue(active.id, stepId, frameId ?? step?.frameAttachmentId, title, detail, {
      owner: id => id === sessionId ? this.runtime?.() : undefined,
      flatten: (frame, ink) => renderFramePng(frame, ink.strokes, ink.color),
    }, 'agent');
    return issue;
  }

  exportReport(sessionId: string) {
    const record = this.manager.list().find(item => item.sessionId === sessionId);
    if (!record) throw new Error('No walkthrough for this owner');
    if (!this.runtime) throw new Error('Walkthrough export unavailable');
    return exportWalkthrough(record, this.manager, this.runtime());
  }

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

  private frameMime(path: string) {
    const extension = extname(path).toLowerCase();
    if (!['.jpg', '.jpeg', '.png'].includes(extension)) throw new Error('Expected a PNG or JPEG frame path');
    return extension === '.png' ? 'image/png' : 'image/jpeg';
  }

  private storeFrame(id: string, path: string) {
    return this.manager.addFrame(id, path, this.frameMime(path));
  }

  frameAdd(sessionId: string, stepId: string, path: string, label?: string) {
    return this.manager.appendFrame(this.owned(sessionId).id, stepId, path, this.frameMime(path), label);
  }

  annotationsGet(sessionId: string, stepId: string) {
    return this.manager.annotationsFor(sessionId, stepId);
  }

  async step(sessionId: string, input: AddStep, framePath?: string, contentPath?: string) {
    const { id, targetDir } = this.owned(sessionId);
    if (!validStepDescription(input.description)) throw new Error('Invalid walkthrough step description');
    if (contentPath !== undefined) input = { ...input, content: await snapshotContent(targetDir, contentPath, input.content) };
    if (framePath) input = { ...input, frameAttachmentId: await this.storeFrame(id, framePath) };
    return { stepId: this.manager.addStep(id, input).id };
  }

  async update(sessionId: string, stepId: string, patch: StepUpdate, framePath?: string, contentPath?: string) {
    const active = this.owned(sessionId);
    if (!active.steps.some(step => step.id === stepId)) throw new Error('Unknown walkthrough step');
    if (contentPath !== undefined) patch = { ...patch, content: await snapshotContent(active.targetDir, contentPath, patch.content) };
    if (framePath) {
      patch = { ...patch, frameAttachmentId: await this.storeFrame(active.id, framePath) };
    }
    return this.manager.updateStep(active.id, stepId, patch);
  }

  waitInput(sessionId: string, timeoutMs?: number) {
    return this.manager.waitInput(this.owned(sessionId).id, timeoutMs);
  }

  narrate(sessionId: string, text: string, stepId?: string) {
    return this.manager.narrate(this.owned(sessionId).id, text, stepId);
  }

  ask(sessionId: string, question: string, options: string[]) {
    return this.manager.ask(this.owned(sessionId).id, question, options);
  }

  followUser(sessionId: string, follow: boolean) {
    return this.manager.followUser(this.owned(sessionId).id, follow);
  }

  recap(sessionId: string) {
    return this.manager.recapSteps(this.owned(sessionId).id);
  }

  end(sessionId: string) {
    return this.manager.end(this.owned(sessionId).id);
  }
}
