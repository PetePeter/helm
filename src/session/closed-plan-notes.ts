/**
 * What becomes of a plan's notes when it closes. Nothing is written then:
 * whether a guess still counts is read off the plan each time, so every way of
 * closing or reopening a plan gives the same result and no note can be lost.
 */
import { readKind, type MemoryRecord } from '../types/memory.js';
import type { PlanItem } from '../types/plan.js';
import { renderNoteLine } from './plan-notes/note-lines.js';

const PROVEN_MAX = 10;
const UNPROVEN_MAX = 5;

/** An unknown plan counts as open: a plan store that failed to load must not hide notes. */
export function isPlanClosed(plan: Pick<PlanItem, 'status' | 'archivedAt'> | null): boolean {
  return plan !== null && (plan.status === 'done' || plan.archivedAt !== undefined);
}

/** A guess belongs to the plan that created it. Without a plan it is never settled. */
export function isSettledGuess(
  record: Pick<MemoryRecord, 'kind' | 'planId'>,
  isClosed: ((planId: string) => boolean) | undefined,
): boolean {
  return record.kind === 'guess' && record.planId !== undefined && isClosed?.(record.planId) === true;
}

/** Notes set aside by hand are left out: the user already decided about those. */
export function openGuesses(notes: readonly MemoryRecord[]): MemoryRecord[] {
  return notes.filter((note) => note.kind === 'guess' && note.dormantSince === undefined);
}

/**
 * The part of a handover that Helm adds from a plan's notes; empty without any.
 * Only notes of the plan's own project: a note without one is private to its session.
 */
export function describePlanNotes(notes: readonly MemoryRecord[], projectId: string | undefined): string {
  const shared = notes.filter((note) => note.projectId !== undefined && note.projectId === projectId);
  const proven = shared.filter((note) => (note.kind === 'fact' || note.kind === 'deadend') && note.dormantSince === undefined);
  return [
    ...section('Facts and dead ends of this plan:', proven, PROVEN_MAX),
    ...section('Unproven, still only guesses:', openGuesses(shared), UNPROVEN_MAX),
  ].join('\n');
}

function section(heading: string, notes: readonly MemoryRecord[], max: number): string[] {
  if (notes.length === 0) return [];
  // Newest first, so a cut costs the oldest.
  const shown = [...notes].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, max);
  const more = notes.length - shown.length;
  return [
    heading,
    // Stuck is about taking a note, and nobody takes one from a closed plan.
    ...shown.map((note) => renderNoteLine({ ...note, kind: readKind(note), stuck: false })),
    ...(more > 0 ? [`${more} more (memory_list with planId)`] : []),
  ];
}
