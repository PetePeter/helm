export type WalkthroughLayout = 'frame' | 'slides' | 'sidebar';
export type WalkthroughStatus = 'running' | 'paused' | 'ended';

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
}

export interface Walkthrough {
  id: string;
  sessionId: string;
  title: string;
  targetDir: string;
  source: 'live' | 'saved' | 'design';
  status: WalkthroughStatus;
  layout: WalkthroughLayout;
  createdAt: number;
  steps: WalkthroughStep[];
  liveStepId?: string;
  userViewedStepId?: string;
  followingUser?: boolean;
}

export type StartWalkthrough = Pick<Walkthrough, 'sessionId' | 'title' | 'targetDir' | 'source'> & { layout?: WalkthroughLayout };
export type StepUpdate = Partial<Omit<WalkthroughStep, 'id' | 'index' | 'parentStepId'>>;
export type AddStep = Pick<WalkthroughStep, 'label' | 'path' | 'intent' | 'parentStepId'> & StepUpdate;
