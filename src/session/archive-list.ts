/**
 * Archive listing: archived plans and sequences flattened into one
 * read-only row list (newest archive first) plus the search the Archive view
 * applies. Pure — main builds the rows, the renderer filters them.
 */
import type { PlanItem, PlanSequence } from '../types/plan.js';

export type ArchiveKind = 'plan' | 'sequence';

export interface ArchiveRow {
  kind: ArchiveKind;
  id: string;
  /** P-number for plans; absent for sequences. */
  humanId?: string;
  title: string;
  /** Description for a plan or mission statement for a sequence. */
  body: string;
  archivedAt: number;
  /** Present only when a suggested plan was rejected before archiving. */
  rejectedAt?: number;
  /** Optional trimmed reason supplied when the suggestion was rejected. */
  rejectionReason?: string;
}

export function buildArchiveList(
  plans: readonly PlanItem[],
  sequences: readonly PlanSequence[],
): ArchiveRow[] {
  const rows: ArchiveRow[] = [];
  for (const p of plans) {
    if (p.archivedAt) {
      rows.push({
        kind: 'plan',
        id: p.id,
        humanId: p.humanId,
        title: p.title,
        body: p.description,
        archivedAt: p.archivedAt,
        ...(p.rejectedAt ? {
          rejectedAt: p.rejectedAt,
          ...(p.rejectionReason ? { rejectionReason: p.rejectionReason } : {}),
        } : {}),
      });
    }
  }
  for (const s of sequences) {
    if (s.archivedAt) rows.push({ kind: 'sequence', id: s.id, title: s.title, body: s.missionStatement, archivedAt: s.archivedAt });
  }
  return rows.sort((a, b) => b.archivedAt - a.archivedAt || a.title.localeCompare(b.title));
}

/**
 * Case-insensitive title search. A bare number ("2600") or a P-number
 * ("p-2600", "P2600") matches that P-number exactly, plus titles mentioning it.
 */
export function filterArchive(rows: readonly ArchiveRow[], query: string): ArchiveRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...rows];
  const num = /^p?-?(\d+)$/.exec(q)?.[1];
  if (num) {
    // A P-number matches whole numbers only: "P-26" never finds P-2600.
    const n = Number(num);
    const mention = new RegExp(`(^|[^\\d])p?-?0*${n}(?!\\d)`, 'i');
    return rows.filter((row) => (row.humanId && Number(row.humanId.replace(/^\D+/, '')) === n) || mention.test(row.title));
  }
  return rows.filter((row) => row.title.toLowerCase().includes(q));
}
