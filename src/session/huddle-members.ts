/**
 * Which of a plan's sessions form its huddle: the one on the lead's branch and those that joined it.
 * Other sessions on the same plan only share it. Pure and without git, so the renderer uses it too.
 */
export interface HuddleBranches {
  factoryBranch?: string;
  factoryLeadBranch?: string;
}

/** `members` in claim order, so the first is the lead. Empty with fewer than two workers. */
export function huddleWorkers<T extends HuddleBranches>(members: readonly T[]): T[] {
  const leadBranch = members.find(member => member.factoryLeadBranch)?.factoryLeadBranch;
  if (!leadBranch) return [];
  const workers = members.filter(member => (member.factoryLeadBranch ?? member.factoryBranch) === leadBranch);
  return workers.length > 1 ? workers : [];
}
