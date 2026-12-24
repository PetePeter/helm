/**
 * What one worker of a huddle has to tell the user: all that its own session card would show. The huddle's item
 * adds them up and names who it is about; the conversation shows them per worker.
 */
import type { SessionTodo } from '../../src/types/todo.js';
import { state, type Session } from '../state.js';
import { useChatStore } from '../stores/chat.js';
import { useLlmNotificationsStore, type LlmNotification } from '../stores/llmNotifications.js';
import { useTodosStore } from '../stores/todos.js';
import { useFlashAttention, type FlashEntry } from '../composables/useFlashAttention.js';
import type { RowChipKey } from '../session-row.js';
import { shownName } from './plan-team.js';

export interface WorkerSignals {
  sessionId: string;
  name: string;
  activity: string;
  /** Why it needs a look, most urgent first. */
  alerts: string[];
  /** Messages not read yet, its answers in the plan's conversation included. */
  unread: number;
  notifications: readonly LlmNotification[];
  todos: readonly SessionTodo[];
  subagents: number;
  artifacts: number;
  scheduledAt: string | null;
  flash: FlashEntry | null;
}

function quotaUsedUp({ quotaUsage }: Session): boolean {
  return [quotaUsage?.fiveHour, quotaUsage?.weekly].some(window => !!window && window.usedPercent >= 100 && window.resetsAtEpochMs > Date.now());
}

export function workerSignals(session: Session): WorkerSignals {
  const alerts: string[] = [];
  if (session.blockedOn || state.sessionStates.get(session.id) === 'waiting') alerts.push('⏳ Waiting');
  if (quotaUsedUp(session)) alerts.push('⛔ Out of quota');
  if (session.frozen) alerts.push('❄️ Frozen');
  return {
    sessionId: session.id,
    name: shownName(session) ?? session.id,
    activity: state.sessionActivityLevels.get(session.id) ?? 'idle',
    alerts,
    unread: useChatStore().unreadCountFor(session.id),
    notifications: useLlmNotificationsStore().bySession.get(session.id) ?? [],
    todos: useTodosStore().todosFor(session.id),
    subagents: session.pendingSubagents ?? 0,
    artifacts: state.artifactCounts.get(session.id) ?? 0,
    scheduledAt: state.pendingSchedules.get(session.id) ?? null,
    flash: useFlashAttention().entries.get(session.id) ?? null,
  };
}

const ACTIVITY_ORDER = ['active', 'inactive'];

/** The dot of all of them together: green as soon as one works. */
export function jointActivity(workers: readonly WorkerSignals[]): string {
  return ACTIVITY_ORDER.find(level => workers.some(worker => worker.activity === level)) ?? 'idle';
}

export const sumOf = (workers: readonly WorkerSignals[], count: (worker: WorkerSignals) => number): number =>
  workers.reduce((total, worker) => total + count(worker), 0);

/** Which chips there is something to show for. */
export function chipsPresent(workers: readonly WorkerSignals[]): Record<RowChipKey, boolean> {
  return {
    notifications: workers.some(worker => worker.notifications.length > 0),
    unread: workers.some(worker => worker.unread > 0),
    scheduled: workers.some(worker => !!worker.scheduledAt),
    todos: workers.some(worker => worker.todos.length > 0),
    subagents: workers.some(worker => worker.subagents > 0),
    artifacts: workers.some(worker => worker.artifacts > 0),
  };
}
