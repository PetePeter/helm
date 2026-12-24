/**
 * A huddle in the session list: its workers' cards become one item, at the lead's place.
 * Pure. Which sessions form a huddle is main's answer (HuddleRecord); nothing here guesses it.
 */
import type { HuddleRecord } from '../../src/types/factory.js';
import type { Session } from '../state.js';

export interface ListHuddle extends HuddleRecord {
  /** The workers that are still there, the lead first. */
  sessions: Session[];
}

/** The records with two or more live workers: main's answer can be a moment older than the session list. */
export function liveHuddles(records: readonly HuddleRecord[], byId: ReadonlyMap<string, Session>): ListHuddle[] {
  return records
    .map(record => ({ ...record, sessions: record.sessionIds.flatMap(id => byId.get(id) ?? []) }))
    .filter(huddle => huddle.sessions.length > 1);
}

export type ListEntry<S> = { kind: 'session'; session: S } | { kind: 'huddle'; huddle: ListHuddle };

/** What a group lists, in order. A huddle stands where its lead does, or its first shown worker if the lead is folded away. */
export function listEntries<S extends { id: string }>(sessions: readonly S[], huddles: readonly ListHuddle[] = []): Array<ListEntry<S>> {
  const shown = new Set(sessions.map(session => session.id));
  return sessions.flatMap((session): Array<ListEntry<S>> => {
    const huddle = huddles.find(item => item.sessionIds.includes(session.id));
    if (!huddle) return [{ kind: 'session', session }];
    return huddle.sessionIds.find(id => shown.has(id)) === session.id ? [{ kind: 'huddle', huddle }] : [];
  });
}
