import { isCheckedKind } from './memory-kind-policy.js';
import type { MemoryRecord, MemoryState } from '../types/memory.js';

/**
 * Two checked notes that say different things. A session marks the pair by
 * linking them as `contradicts`; Helm never guesses at one. The mark is on both
 * records, so either note alone says that it is disputed, and it goes when one
 * of them is corrected or deleted, or when the link is taken back.
 */

/** Marking writes to both notes, so both must belong to one project (or one project-less session). */
export function canDispute(a: MemoryRecord | undefined, b: MemoryRecord | undefined): boolean {
  if (!a || !b || a.id === b.id) return false;
  if (!isCheckedKind(a.kind) || !isCheckedKind(b.kind)) return false;
  return a.projectId === b.projectId && (a.projectId !== undefined || a.sessionId === b.sessionId);
}

export function isDisputedPair(state: MemoryState, aId: string, bId: string): boolean {
  return state.records.some((record) => record.id === aId && record.disputedWith?.includes(bId) === true);
}

export function markDisputed(state: MemoryState, aId: string, bId: string): void {
  for (const [id, other] of [[aId, bId], [bId, aId]]) {
    const record = state.records.find((item) => item.id === id);
    if (record && !record.disputedWith?.includes(other)) record.disputedWith = [...record.disputedWith ?? [], other];
  }
}

/** Settle one pair, or with no partner given every dispute the note is in. */
export function settleDisputes(state: MemoryState, id: string, partnerId?: string): void {
  for (const record of state.records) {
    if (!record.disputedWith) continue;
    const kept = record.disputedWith.filter((other) => {
      const inPair = record.id === id || other === id;
      return !inPair || (partnerId !== undefined && record.id !== partnerId && other !== partnerId);
    });
    setPartners(record, kept);
  }
}

/**
 * Forget partners that no longer exist and give a one-sided mark its other
 * side. Run on load and after every change, so no way of deleting a note has to
 * know about disputes, and neither does an older Helm that shared the file.
 */
export function tidyDisputes(state: MemoryState): void {
  if (!state.records.some((record) => record.disputedWith)) return;
  const ids = new Set(state.records.map((record) => record.id));
  for (const record of state.records) {
    if (record.disputedWith) setPartners(record, record.disputedWith.filter((other) => other !== record.id && ids.has(other)));
  }
  for (const record of [...state.records]) {
    for (const other of record.disputedWith ?? []) markDisputed(state, record.id, other);
  }
}

/** New evidence for the same text supports one side; only a changed statement settles the dispute. */
export function isCorrection(before: MemoryRecord, after: MemoryRecord): boolean {
  return before.tldr !== after.tldr || before.content !== after.content
    || before.kind !== after.kind || before.scope !== after.scope;
}

function setPartners(record: MemoryRecord, partners: string[]): void {
  if (partners.length > 0) record.disputedWith = [...new Set(partners)];
  else delete record.disputedWith;
}
