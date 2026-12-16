/**
 * The floor's event log (docs/factory-pane.md, Event log).
 *
 * Half of it is already on record: merges and conflicts live in `Factory.merges`,
 * asks in `asks` / `settledAsks`. Those are derived here, never stored twice.
 * Only kinds with no other home (spawn, pause/resume, push retry, refusals) are
 * stored in `Factory.events`, each by one FactoryManager mutator.
 */
import { FACTORY_EVENT_KINDS, type Factory, type FactoryEvent, type FactoryMerge } from '../types/factory.js';
import { isRecord } from './persistence-utils.js';

/** How many events a factory keeps, and how many the floor shows. */
export const EVENTS_KEPT = 30;

const PUSH_TEXT: Record<string, string> = { ok: 'pushed', failed: 'push failed', local: 'not pushed (local)', off: 'push off' };

/** Append to the stored ring, dropping the oldest past EVENTS_KEPT. */
export function appendEvent(events: readonly FactoryEvent[] | undefined, event: FactoryEvent): FactoryEvent[] {
  return [...(events ?? []), { ...event }].slice(-EVENTS_KEPT);
}

function mergeEvent(merge: FactoryMerge): FactoryEvent {
  const plan = merge.planId ? { planId: merge.planId } : {};
  if (merge.state === 'conflict') {
    return { at: merge.at, kind: 'conflict', text: `${merge.from} → ${merge.into} conflicts`, detail: `Conflicts in ${merge.files.join(', ')}`, ...plan };
  }
  return {
    at: merge.at, kind: 'merge', text: `${merge.from} → ${merge.into} merged, ${PUSH_TEXT[merge.push] ?? merge.push}`,
    ...(merge.error ? { detail: merge.error } : {}), ...plan,
  };
}

/**
 * The whole log, newest first, capped at EVENTS_KEPT. `nameOf` names an asker
 * like the spawn events do; an asker that is gone falls back to its role id.
 */
export function factoryEvents(factory: Factory, nameOf: (sessionId: string) => string | undefined = () => undefined): FactoryEvent[] {
  const asked = [...(factory.asks ?? []), ...(factory.settledAsks ?? [])].map((ask): FactoryEvent =>
    ({ at: ask.at, kind: 'ask', text: `${nameOf(ask.sessionId) ?? ask.roleId} asks: ${ask.question}`, sessionId: ask.sessionId }));
  const settled = (factory.settledAsks ?? []).map((ask): FactoryEvent =>
    ({ at: ask.settledAt, kind: 'settle', text: `Settled: ${ask.question}${ask.answer ? ` → ${ask.answer}` : ''}`, sessionId: ask.sessionId }));
  return [...(factory.merges ?? []).map(mergeEvent), ...asked, ...settled, ...(factory.events ?? []).map(event => ({ ...event }))]
    .sort((a, b) => b.at - a.at)
    .slice(0, EVENTS_KEPT);
}

export function isFactoryEvent(value: unknown): boolean {
  return isRecord(value)
    && typeof value.at === 'number'
    && (FACTORY_EVENT_KINDS as readonly unknown[]).includes(value.kind)
    && typeof value.text === 'string'
    && (value.detail === undefined || typeof value.detail === 'string')
    && (value.sessionId === undefined || typeof value.sessionId === 'string')
    && (value.planId === undefined || typeof value.planId === 'string');
}
