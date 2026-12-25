/** The words of the question behind the X on a sequence's band (docs/software-factory.md, Removing a sequence). */
import type { SequenceRemovalQuestion, SequenceRemovalTold } from '../../src/session/factory-close.js';

type Member = SequenceRemovalQuestion['members'][number];
const named = (members: readonly Member[]) => members.map(m => m.locked ? `${m.name} (locked)` : m.name).join(', ');

export interface RemovalLine { label: string; text: string }

export function removalLines(question: SequenceRemovalQuestion): RemovalLine[] {
  const managers = question.members.filter(m => m.manager);
  const others = question.members.filter(m => !m.manager);
  const lines: RemovalLine[] = [];
  if (!question.members.length) lines.push({ label: 'Stops', text: 'nobody, none of its sessions is running.' });
  if (managers.length) lines.push({ label: 'Stops', text: `manager ${named(managers)}` });
  if (others.length) lines.push({ label: 'Stops', text: `${others.length === 1 ? 'worker or reviewer' : `${others.length} workers and reviewers:`} ${named(others)}` });
  if (question.staying.length) lines.push({ label: 'Keeps running', text: `${question.staying.join(', ')} (attached by you)` });
  if (question.plans.length) lines.push({ label: 'Back to coding', text: question.plans.join(', ') });
  lines.push({ label: 'Stays', text: 'its plans, the sequence, branches, worktrees and uncommitted files.' });
  return lines;
}

/** Sent back with Remove: the main process stops nobody beyond it. */
export function toldBy(question: SequenceRemovalQuestion): SequenceRemovalTold {
  return { sessionIds: question.members.map(m => m.sessionId) };
}
