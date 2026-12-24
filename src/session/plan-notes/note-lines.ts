/**
 * The one place that turns plan notes into hook text. Note text is written by an
 * AI and read by another one, so it is quoted and stripped of everything that
 * could make it pass for a Helm marker or a second line.
 */
import { UNCHECKED_KIND, type MemoryReadKind } from '../../types/memory.js';

export const NOTE_TITLE_MAX = 120;
export const NOTE_SCOPE_MAX = 80;
const NOTE_ID_MAX = 40;

export interface NoteLine {
  id: string;
  kind: MemoryReadKind;
  tldr: string;
  scope?: string;
  disputedWith?: readonly string[];
  /** The session was told this as checked, and it no longer is. */
  steppedDown?: boolean;
  /** Name of the session working on it. */
  takenBy?: string;
  minutesLeft?: number;
  /** Came back too often without new evidence. */
  stuck?: boolean;
  answeredBy?: string;
  /** The session was told it was taken, and it no longer is. */
  freed?: boolean;
  /** How often it was put back. */
  tries?: number;
}

/** One line of harmless text, at most `max` characters. */
export function cleanNoteText(text: string, max: number): string {
  const flat = text
    // Control, format (bidi, zero-width), lone surrogates and every kind of space or line break.
    .replace(/[\p{C}\p{Z}]+/gu, ' ')
    .replace(/["“”„‟«»＂]/g, "'")
    .replace(/[<＜]/g, '‹')
    .replace(/[>＞]/g, '›')
    .replace(/\p{Ps}/gu, '(')
    .replace(/\p{Pe}/gu, ')')
    .trim();
  const characters = [...flat];
  return characters.length <= max ? flat : `${characters.slice(0, max - 1).join('').trimEnd()}…`;
}

export function renderNoteLine(note: NoteLine): string {
  const id = (value: string) => cleanNoteText(value, NOTE_ID_MAX);
  const disputed = note.disputedWith?.length
    ? ` DISPUTED with ${id(note.disputedWith[0])}${note.disputedWith.length > 1 ? ` and ${note.disputedWith.length - 1} more` : ''}`
    : '';
  const scope = note.scope ? ` (scope: "${cleanNoteText(note.scope, NOTE_SCOPE_MAX)}")` : '';
  const steppedDown = note.steppedDown ? ' (no longer checked)' : '';
  return `- ${note.kind} ${id(note.id)}${disputed}${poolState(note)}: "${cleanNoteText(note.tldr, NOTE_TITLE_MAX)}"${scope}${steppedDown}`;
}

export interface FileNoteLine extends NoteLine {
  /** The file is not what it was when the note was checked. */
  stale: boolean;
}

const FILE_PATH_MAX = 200;
const MORE_IDS_MAX = 3;
const KIND_NAMES: Readonly<Record<MemoryReadKind, [one: string, many: string]>> = {
  fact: ['fact', 'facts'], deadend: ['dead end', 'dead ends'], guess: ['guess', 'guesses'],
  question: ['question', 'questions'], idea: ['idea', 'ideas'], [UNCHECKED_KIND]: ['unchecked', 'unchecked'],
};

/** One line for a file: how many notes, the first of them, and the ids of a few more. `notes` is not empty and in order of importance. */
export function renderFileLine(file: string, notes: readonly FileNoteLine[]): string {
  const counts = (Object.keys(KIND_NAMES) as MemoryReadKind[]).flatMap((kind) => {
    const count = notes.filter((note) => note.kind === kind).length;
    return count > 0 ? [`${count} ${KIND_NAMES[kind][count === 1 ? 0 : 1]}`] : [];
  });
  const stale = notes.filter((note) => note.stale).length;
  const mark = (note: FileNoteLine) => (note.stale ? ' (check again)' : '');
  const [first, ...rest] = notes;
  const ids = rest.slice(0, MORE_IDS_MAX).map((note) => `${cleanNoteText(note.id, NOTE_ID_MAX)}${mark(note)}`);
  if (rest.length > ids.length) ids.push(`${rest.length - ids.length} more`);
  return `- ${cleanNoteText(file, FILE_PATH_MAX)}: ${counts.join(', ')}`
    + `${stale > 0 ? `; ${stale} to check again, the file differs from when it was checked` : ''}.`
    + ` ${renderNoteLine(first).slice(2)}${mark(first)}${ids.length > 0 ? `. Also: ${ids.join(', ')}` : ''}`;
}

function poolState({ takenBy, minutesLeft, stuck, answeredBy, freed, tries }: NoteLine): string {
  if (takenBy) return ` taken by "${cleanNoteText(takenBy, NOTE_ID_MAX)}"${minutesLeft === undefined ? '' : `, ${minutesLeft} min left`}`;
  if (answeredBy) return ` answered by ${cleanNoteText(answeredBy, NOTE_ID_MAX)}`;
  if (stuck) return ` stuck, tried ${tries ?? 0}x`;
  if (tries) return ` free, tried ${tries}x`;
  return freed ? ' free again' : '';
}

/**
 * As many whole lines as fit in `budget`, in the given order. When some do not,
 * the last line is `more(n)`, which counts against the budget too.
 */
export function fitLines(lines: readonly string[], budget: number, more: (left: number) => string): { text: string; shown: number } {
  const textFor = (shown: number) => {
    const left = lines.length - shown;
    const parts = left > 0 ? [...lines.slice(0, shown), more(left)] : lines.slice(0, shown);
    return parts.join('\n');
  };
  for (let shown = lines.length; shown > 0; shown--) {
    const text = textFor(shown);
    if (text.length <= budget) return { text, shown };
  }
  return { text: '', shown: 0 };
}

const KIND_RANK: Readonly<Record<MemoryReadKind, number>> = { fact: 1, deadend: 1, question: 2, guess: 2, idea: 3, [UNCHECKED_KIND]: 4 };

/** What to read first: open disputes, then checked notes, then the rest; newest first within each. */
export function byImportance(a: NoteLine & { updatedAt: number }, b: NoteLine & { updatedAt: number }): number {
  const rank = (note: NoteLine) => (note.disputedWith?.length ? 0 : KIND_RANK[note.kind]);
  return rank(a) - rank(b) || b.updatedAt - a.updatedAt;
}
