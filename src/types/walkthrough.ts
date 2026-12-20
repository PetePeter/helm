export type WalkthroughLayout = 'frame' | 'slides' | 'sidebar';
export type WalkthroughStatus = 'running' | 'paused' | 'ended';

export type CaseMode = 'wait' | 'queue';

export interface WalkthroughStep {
  id: string;
  index: number;
  label: string;
  path: string;
  intent: string;
  outcome: 'pending' | 'pass' | 'fail' | 'evidence';
  note: string;
  content?: { format: 'md' | 'html'; body: string };
  frameAttachmentId?: string;
  parentStepId?: string;
  suggestedMode?: CaseMode;
  caseMode?: CaseMode;
  seeding?: boolean;
}

export const MAX_INK_POINTS = 5000;
export const MAX_INK_STROKES = 500;
export const MAX_INK_COORDINATE = 32768;

export interface InkPoint { x: number; y: number }
export interface InkStroke { tool: 'pen' | 'box'; points: InkPoint[] }
export interface Annotation {
  stepId: string;
  frameAttachmentId: string;
  strokes: InkStroke[];
  color: string;
}

export const WALKTHROUGH_COMMENT_LIMIT = 4_000;
export type InterjectionKind = 'case' | 'comment' | 'pause' | 'resume';
export interface WalkthroughContext {
  walkthroughId: string;
  stepId: string | null;
  kind: InterjectionKind;
  mode?: CaseMode;
  caseStepId?: string;
}

export interface Walkthrough {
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
  resumeAfterCases?: boolean;
  interjections?: (Omit<WalkthroughContext, 'walkthroughId'> & { text: string; at: number; failed?: boolean })[];
  liveStepId?: string;
  userViewedStepId?: string;
  followingUser?: boolean;
}

export type StartWalkthrough = Pick<Walkthrough, 'sessionId' | 'title' | 'targetDir' | 'source'> & { layout?: WalkthroughLayout };
export type StepUpdate = Partial<Omit<WalkthroughStep, 'id' | 'index' | 'parentStepId' | 'caseMode'>>;
export type AddStep = Pick<WalkthroughStep, 'label' | 'path' | 'intent' | 'parentStepId'> & Omit<StepUpdate, 'seeding' | 'suggestedMode'>;

export function waitingForCase(record: Walkthrough): boolean {
  return record.steps.some(step => step.caseMode === 'wait' && step.outcome === 'pending');
}
