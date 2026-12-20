export type WalkthroughLayout = 'frame' | 'slides' | 'sidebar';
export type WalkthroughStatus = 'running' | 'paused' | 'ended';

export const MAX_STEP_DESCRIPTION = 2000;

export function validStepDescription(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.length <= MAX_STEP_DESCRIPTION);
}

export function stepDescription(step: WalkthroughStep): string {
  return step.description?.trim() || [step.path, step.intent].filter(Boolean).join('\n\n');
}

export const MAX_STEP_FRAMES = 16;
export interface StepFrame { frameId: string; label?: string }
export type CaseMode = 'wait' | 'queue';

export interface WalkthroughStep {
  id: string;
  index: number;
  label: string;
  path: string;
  intent: string;
  description?: string;
  verdict?: 'pass' | 'fail';
  outcome: 'pending' | 'pass' | 'fail' | 'evidence';
  note: string;
  content?: { format: 'md' | 'html'; body: string };
  frames?: StepFrame[];
  frameAttachmentId?: string;
  parentStepId?: string;
  recapOf?: string;
  recapSkipped?: boolean;
  captions?: string[];
  suggestedMode?: CaseMode;
  caseMode?: CaseMode;
  seeding?: boolean;
}

export const MAX_INK_BATCH_POINTS = 128;
export const MAX_ISSUE_TITLE_LENGTH = 200;
export const MAX_INK_POINTS = 5000;
export const MAX_INK_STROKES = 500;
export const MAX_INK_COORDINATE = 32768;

export interface InkPoint { x: number; y: number }
export interface InkStroke {
  tool: 'pen' | 'box';
  points: InkPoint[];
  /** Absent on desktop strokes, including annotations saved before mobile drawing. */
  author?: string;
  strokeId?: string;
}
export function validStroke(value: unknown): value is InkStroke {
  if (!value || typeof value !== 'object') return false;
  const { tool, points } = value as Partial<InkStroke>;
  return Array.isArray(points) && points.length > 0 && points.length <= MAX_INK_POINTS
    && (tool === 'pen' || (tool === 'box' && points.length === 2))
    && points.every(point => Number.isFinite(point?.x) && Number.isFinite(point?.y)
      && point.x >= 0 && point.x <= MAX_INK_COORDINATE && point.y >= 0 && point.y <= MAX_INK_COORDINATE);
}

export interface Annotation {
  stepId: string;
  frameAttachmentId: string;
  strokes: InkStroke[];
  color: string;
}

export const WALKTHROUGH_COMMENT_LIMIT = 4_000;
export type InterjectionKind = 'verdict' | 'answer' | 'issue' | 'case' | 'comment' | 'pause' | 'resume';
export interface WalkthroughContext {
  walkthroughId: string;
  stepId: string | null;
  kind: InterjectionKind;
  mode?: CaseMode;
  caseStepId?: string;
  questionId?: string;
}

export const ISSUE_STATUSES = ['investigating', 'planned', 'no factory', 'building', 'blocked', 'fixed'] as const;

export interface WalkthroughIssue {
  caseStepId?: string;
  author?: 'agent' | 'user';
  title?: string;
  detail?: string;
  planId: string;
  humanId?: string;
  stepId: string;
  status: (typeof ISSUE_STATUSES)[number];
}

export function issueLabel(issue: WalkthroughIssue): string {
  return [issue.humanId ?? issue.planId, issue.status, issue.author === 'agent' ? 'Agent' : 'User'].join(' · ');
}

export type WalkthroughInput = Omit<WalkthroughContext, 'walkthroughId'> & {
  text: string;
  at: number;
  failed?: boolean;
  delivered?: boolean;
};

export interface Walkthrough {
  issues?: WalkthroughIssue[];
  frozen?: boolean;
  annotations?: Annotation[];
  id: string;
  sessionId: string;
  title: string;
  targetDir: string;
  source: 'live' | 'saved' | 'design';
  status: WalkthroughStatus;
  layout: WalkthroughLayout;
  createdAt: number;
  steps: WalkthroughStep[];
  pendingQuestion?: { id: string; question: string; options: string[]; stepId: string | null };
  resumeAfterCases?: boolean;
  interjections?: WalkthroughInput[];
  liveStepId?: string;
  userViewedStepId?: string;
  followingUser?: boolean;
}

export type StartWalkthrough = Pick<Walkthrough, 'sessionId' | 'title' | 'targetDir' | 'source'> & { layout?: WalkthroughLayout };
export type StepUpdate = Partial<Omit<WalkthroughStep, 'verdict' | 'id' | 'index' | 'recapOf' | 'recapSkipped' | 'parentStepId' | 'caseMode' | 'captions' | 'frames'>>;
export type AddStep = Pick<WalkthroughStep, 'label' | 'parentStepId' | 'recapOf'> & Omit<StepUpdate, 'seeding' | 'suggestedMode'>;

export function recapRows(record: Walkthrough) {
  const fixed = new Set(record.issues?.filter(issue => issue.status === 'fixed').map(issue => issue.stepId));
  const demos = new Map(record.steps.filter(step => step.recapOf).map(step => [step.recapOf, step]));
  return record.steps.filter(step => fixed.has(step.id) && !step.recapOf
    && !(step.caseMode === 'wait' && step.outcome !== 'pending'))
    .map(original => ({ original, demo: demos.get(original.id) }));
}

export function waitingForCase(record: Walkthrough): boolean {
  return record.steps.some(step => step.caseMode === 'wait' && step.outcome === 'pending');
}
