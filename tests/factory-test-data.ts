import type { FactoryNode, MemberNode } from '../src/types/factory.js';

export function member(sessionId: string, roleId: string, children: MemberNode[] = [], extra: Partial<MemberNode> = {}): MemberNode {
  return { sessionId, name: `name-${sessionId}`, roleId, children, ...extra };
}

export function factory(id: string, members: MemberNode[] = [], extra: Partial<FactoryNode> = {}): FactoryNode {
  return {
    id,
    projectId: 'proj',
    name: `factory-${id}`,
    targetBranch: 'master',
    maxWorkers: 3,
    pushToRemote: false,
    workerCount: 0,
    readyCount: 0,
    intake: [],
    intakeCount: 0,
    paused: false,
    cap: { state: 'ok' },
    asks: [],
    settledAsks: [],
    merges: [],
    events: [],
    members,
    sequenceIds: [],
    ...extra,
  };
}

/** FM -> two SMs -> workers, plus an ad-hoc member beside the FM. */
export function sampleTree(): MemberNode[] {
  return [
    member('fm', 'factory-manager', [
      member('sm-a', 'sequence-manager', [member('w1', 'worker'), member('r1', 'reviewer')]),
      member('sm-b', 'sequence-manager', [member('w2', 'worker')]),
    ]),
    member('adhoc', 'adhoc'),
  ];
}
