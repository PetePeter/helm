/**
 * Factory status contract shared by the backend and the Factory dock pane.
 *
 * The backend owns the source of truth; the renderer only mirrors it. The shape
 * is intentionally flat and serialisable so it crosses the preload bridge as-is.
 */

export interface FactoryStatus {
  factories: FactoryNode[];
}

export interface FactoryNode {
  id: string;
  projectId: string;
  name: string;
  targetBranch: string;
  maxWorkers: number;
  pushToRemote: boolean;
  workerCount: number;
  readyCount: number;
  intakeCount: number;
  /** A manager is blocked on the user; `sessionId` is the asker. */
  pending?: { sessionId: string; roleId: string; question: string; at: number };
  members: MemberNode[];
}

/**
 * One session in a factory. `roleId` is one of
 * 'factory-manager' | 'sequence-manager' | 'worker' | 'reviewer' | 'adhoc'.
 */
export interface MemberNode {
  sessionId: string;
  name: string;
  roleId: string;
  planId?: string;
  branch?: string;
  children: MemberNode[];
}
