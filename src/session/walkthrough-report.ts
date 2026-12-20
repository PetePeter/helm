import { randomUUID } from 'node:crypto';
import { sep } from 'node:path';
import type { Walkthrough } from '../types/walkthrough.js';
import type { ArtifactManager } from './artifact-manager.js';
import type { ArtifactAttachmentManager } from './artifact-attachment-manager.js';
import type { PlanManager } from './plan-manager.js';
import type { PlanAttachmentManager } from './plan-attachment-manager.js';
import type { WalkthroughManager } from './walkthrough-manager.js';
import { renderFramePng } from './walkthrough-frame-store.js';

export interface WalkthroughRuntime {
  planManager: PlanManager;
  planAttachmentManager: PlanAttachmentManager;
  artifacts: ArtifactManager;
  attachments: ArtifactAttachmentManager;
}

// Keep supplied strings literal within the report. The normal artifact viewer
// still treats the entire resulting Markdown document as untrusted.
function literal(value: string) {
  return value.replace(/\s+/g, ' ').replace(/[\\*_[\]<>#|&!~]/g, '\\$&');
}

export async function exportWalkthrough(record: Walkthrough, manager: WalkthroughManager,
    { artifacts, attachments, planManager }: WalkthroughRuntime) {
  const artifactId = randomUUID();
  const lines = ['# ' + literal(record.title), record.status];
  const recap: string[] = [];
  try {
    for (const step of record.steps) {
      lines.push('## ' + step.index + '. ' + literal(step.label), 'Path: ' + literal(step.path),
        'Intent: ' + literal(step.intent), 'Outcome: ' + (step.verdict ?? step.outcome) + (step.verdict ? ' (reviewer override, agent: ' + step.outcome + ')' : ''), literal(step.note));
      for (const caption of step.captions ?? []) lines.push('Caption: ' + literal(caption));
      for (const [index, frame] of (step.frames ?? []).entries()) {
        const source = manager.getFrame(record.id, frame.frameId);
        if (!source) throw new Error('Missing walkthrough frame');
        const ink = record.annotations?.find(a => a.stepId === step.id && a.frameAttachmentId === frame.frameId);
        const content = await renderFramePng(source, ink?.strokes ?? [], ink?.color ?? '#000000');
        const filename = 'step-' + step.index + '-' + (index + 1) + '.png';
        const image = attachments.add(artifactId, { filename, content, contentType: 'image/png' });
        // The Markdown renderer converts absolute paths to helm-img URLs itself.
        const url = attachments.getPath(artifactId, image.id).split(sep).join('/');
        lines.push(literal(frame.label || filename), '![Frame ' + (index + 1) + '](<' + url + '>)');
      }
      const issues = record.issues?.filter(i => i.stepId === step.id) ?? [];
      for (const issue of issues) {
        const plan = planManager.getItem(issue.planId);
        lines.push('### ' + literal(issue.humanId ?? issue.planId) + ' · ' + (issue.author ?? 'user') +
          ' · ' + (plan?.status ?? issue.status), literal(issue.title ?? plan?.title ?? ''), literal(issue.detail ?? ''));
      }
      if (step.caseMode !== 'wait' && (step.verdict ?? step.outcome) === 'pass' && issues.length) {
        recap.push('- ' + step.index + '. ' + literal(step.label) + ' — ' + literal(step.note));
      }
    }
    lines.push('## Recap', 'Steps: ' + record.steps.length + ' · Issues: ' + (record.issues?.length ?? 0),
      recap.length ? recap.join('\n') : 'No fixes to replay.');
    // create reveals immediately. Publish only once all images are available.
    artifacts.create(record.sessionId, record.title, 'markdown', lines.join('\n\n'), undefined, artifactId);
    return { artifactId };
  } catch (error) {
    if (!artifacts.get(artifactId)) attachments.deleteForArtifact(artifactId);
    throw error;
  }
}
