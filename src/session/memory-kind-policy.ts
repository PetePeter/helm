import {
  UNKNOWN_MEMORY_FIELDS,
  isMemoryKind,
  MEMORY_KINDS,
  type MemoryEvidence,
  type MemoryKind,
  type MemoryRecord,
} from '../types/memory.js';
import { isNewEvidence, restartClock } from './plan-notes/note-clock.js';

export const IDEA_CONTENT_MAX_BYTES = 8_192;
export const EVIDENCE_QUOTE_MAX = 500;
/** Evidence source, scope, revisit condition and each file path. */
export const NOTE_TEXT_MAX = 300;
export const NOTE_FILES_MAX = 20;
/** Tldr prefix marking an operator memory as a pending "call me when…" watch. */
export const RING_ME_PREFIX = '[RING-ME]';

/**
 * `checked` kinds claim that somebody looked: evidence on them stamps who did,
 * and their text may not change without new evidence.
 */
const CHECKED_KINDS: Readonly<Record<MemoryKind, boolean>> = { fact: true, guess: false, idea: false, question: false, deadend: true };

export function isCheckedKind(kind: unknown): boolean {
  return isMemoryKind(kind) && CHECKED_KINDS[kind];
}

/** Somebody still has to find out. On a plan these notes make up the pool. */
export function isOpenKind(kind: unknown): boolean {
  return isMemoryKind(kind) && !CHECKED_KINDS[kind];
}

/**
 * The records as a reader may see them: a note counts as answered only while the
 * note that answers it exists and is still checked. The stored link stays, so the
 * answer is back once that note is checked again.
 */
export function withLiveAnswers(records: MemoryRecord[]): MemoryRecord[] {
  if (!records.some((record) => record.answeredBy !== undefined)) return records;
  const checked = new Set(records.filter((record) => isCheckedKind(record.kind)).map((record) => record.id));
  return records.map((record) => {
    if (record.answeredBy === undefined || checked.has(record.answeredBy)) return record;
    const { answeredBy: _withdrawn, ...open } = record;
    return open;
  });
}

const STAMPS = ['verifiedAt', 'verifiedByPlanId', 'verifiedBySessionId', 'checkedFiles'] as const;

/** The examples are for the sessions that read a refusal and have to retry. */
const EVIDENCE_EXAMPLE = 'evidence: {"quote": "3 of 3 runs passed", "source": "npm test, 2026-01-31"}';
const SCOPE_EXAMPLE = 'scope: "Windows 11, Wi-Fi only"';

/** What a caller may say about a note. Ids and dates are not among it: Helm fills those in. */
export interface NoteInput {
  kind?: MemoryKind;
  evidence?: MemoryEvidence;
  /** On update, an empty text or list clears the field. */
  scope?: string;
  revisitWhen?: string;
  files?: string[];
}

export interface NoteWriter {
  at: number;
  sessionId?: string;
  planId?: string | null;
  /** Hashes of the note's files as the writer has them now. */
  hashFiles?: (files: readonly string[]) => Record<string, string>;
}

type KindSource = Pick<MemoryRecord, 'kind' | typeof UNKNOWN_MEMORY_FIELDS>;

/** The kind on file, also when a broken field makes the note read as unchecked. */
export function storedKind(record: KindSource): unknown {
  return record.kind ?? record[UNKNOWN_MEMORY_FIELDS]?.kind;
}

/** Ideas and questions tell nobody anything yet, so they are absent from every automatic fact-recall path. */
export function isGeneralMemoryCandidate(record: KindSource): boolean {
  const kind = storedKind(record);
  return kind !== 'idea' && kind !== 'question';
}

/** The ring prefix is supplied by the hook layer to keep its policy canonical. */
export function getRingMemoryRequests(records: readonly MemoryRecord[], prefix: string): string[] {
  return records
    .filter(isGeneralMemoryCandidate)
    .map((record) => record.tldr)
    .filter((tldr) => tldr.startsWith(prefix));
}

/**
 * Apply a create or update to `base` and return the result, or throw what is
 * missing. The only place where a note's kind, evidence and stamps change.
 */
export function writeNote(
  base: MemoryRecord,
  input: NoteInput & { tldr?: string; content?: string },
  writer: NoteWriter,
): MemoryRecord {
  if (input.kind !== undefined && !isMemoryKind(input.kind)) {
    throw new Error(`kind must be one of: ${MEMORY_KINDS.join(', ')}`);
  }
  const kind = input.kind ?? base.kind;
  const evidence = input.evidence === undefined ? undefined : cleanEvidence(input.evidence);
  const next: MemoryRecord = {
    ...base,
    ...(base.taken ? { taken: { ...base.taken } } : {}),
    tldr: input.tldr ?? base.tldr,
    content: input.content ?? base.content,
    ...(kind ? { kind } : {}),
    ...(evidence ? { evidence } : {}),
  };
  if (input.scope !== undefined) setOrClear(next, 'scope', cleanText(input.scope, 'scope'));
  if (input.revisitWhen !== undefined) setOrClear(next, 'revisitWhen', cleanText(input.revisitWhen, 'revisitWhen'));
  if (input.files !== undefined) setOrClear(next, 'files', cleanFiles(input.files));
  assertKindRules(base, next, evidence !== undefined);

  const checked = kind !== undefined && CHECKED_KINDS[kind];
  const restamp = checked && evidence !== undefined;
  // One check is one plan, session and date: never leave part of the last one.
  const clearStamps = restamp || (kind !== undefined && !checked);
  if (clearStamps) for (const field of STAMPS) delete next[field];
  if (restamp) {
    next.verifiedAt = writer.at;
    if (writer.planId) next.verifiedByPlanId = writer.planId;
    if (writer.sessionId) next.verifiedBySessionId = writer.sessionId;
    const hashes = next.files ? writer.hashFiles?.(next.files) ?? {} : {};
    if (Object.keys(hashes).length > 0) next.checkedFiles = { at: writer.at, hashes };
  }
  const set = (['kind', 'evidence', 'scope', 'revisitWhen', 'files'] as const).filter((field) => input[field] !== undefined);
  dropRawValues(next, [...set, ...(clearStamps ? STAMPS : [])]);
  if (kind === 'guess' && writer.sessionId) next.guessedBySessionId ??= writer.sessionId;
  if (evidence && isNewEvidence(base.evidence, evidence)) restartClock(next, writer.at);
  // A stuck note opens again when somebody who can judge it, its lead or the user, has changed it.
  if (next.stuck && (!writer.sessionId || writer.sessionId === next.stuck.lead)) {
    delete next.stuck;
    delete next.emptyReturns;
  }
  // Saying what a note is answers that it was wrong.
  if (input.kind !== undefined) delete next.wrong;
  // Settling a note, by whoever does it, ends the work on it.
  if (checked) {
    delete next.taken;
    delete next.stuck;
    delete next.emptyReturns;
    delete next.answeredBy;
    delete next.answeredBySessionId;
  }
  return next;
}

function assertKindRules(base: MemoryRecord, next: MemoryRecord, hasEvidence: boolean): void {
  const { kind } = next;
  if (hasEvidence && !kind) {
    throw new Error('Evidence needs a kind: this note is unchecked. Pass kind as well, for example '
      + `kind: "fact", ${EVIDENCE_EXAMPLE}`);
  }
  const kindChanged = kind !== base.kind;
  const textChanged = next.tldr !== base.tldr || next.content !== base.content;
  if (base.wrong && !kind && textChanged) {
    throw new Error('This note is marked wrong. Pass a kind with the corrected text, for example '
      + `kind: "fact", ${EVIDENCE_EXAMPLE}, or put it back first with wrong: "".`);
  }
  if (kind === 'fact' && kindChanged && !hasEvidence) {
    throw new Error('A fact needs evidence in this call: a short quote and its source. Pass for example '
      + `${EVIDENCE_EXAMPLE}. Not checked yet? Use kind: "guess".`);
  }
  if (kind === 'deadend' && !next.scope) {
    throw new Error(`A deadend needs a scope: where it was tried and failed. Pass for example ${SCOPE_EXAMPLE}`);
  }
  if (isVerified(base) && !hasEvidence) {
    if (kind === 'deadend' && kindChanged) {
      throw new Error('This note was verified, so turning it into a deadend needs new evidence. Pass for example '
        + EVIDENCE_EXAMPLE);
    }
    if (textChanged && (!kind || CHECKED_KINDS[kind])) {
      throw new Error('This note was verified, so changing its tldr or content needs new evidence. Pass for example '
        + `kind: "fact", ${EVIDENCE_EXAMPLE}. No evidence? Pass kind: "guess" with the new text.`);
    }
  }
  if (kind === 'idea' && !next.projectId) throw new Error('An idea memory requires a project-scoped session');
  if (storedKind(next) === 'idea' && new TextEncoder().encode(next.content).byteLength > IDEA_CONTENT_MAX_BYTES) {
    throw new Error(`Idea content must be at most ${IDEA_CONTENT_MAX_BYTES} UTF-8 bytes`);
  }
}

/** Also true for a fact that only reads as unchecked because one of its fields is broken. */
function isVerified(record: MemoryRecord): boolean {
  return storedKind(record) === 'fact' || record.verifiedAt !== undefined
    || record[UNKNOWN_MEMORY_FIELDS]?.verifiedAt !== undefined;
}

/** A field that was just written no longer needs the unreadable value it was loaded with. */
function dropRawValues(record: MemoryRecord, fields: readonly string[]): void {
  const raw = record[UNKNOWN_MEMORY_FIELDS];
  if (!raw) return;
  const kept = Object.entries(raw).filter(([field]) => !fields.includes(field));
  if (kept.length > 0) record[UNKNOWN_MEMORY_FIELDS] = Object.fromEntries(kept);
  else delete record[UNKNOWN_MEMORY_FIELDS];
}

function setOrClear<K extends 'scope' | 'revisitWhen' | 'files'>(record: MemoryRecord, field: K, value: MemoryRecord[K]): void {
  if (value === undefined) delete record[field];
  else record[field] = value;
}

function cleanEvidence(value: unknown): MemoryEvidence {
  const { quote, source } = (typeof value === 'object' && value !== null ? value : {}) as Partial<Record<string, unknown>>;
  const missing = Object.entries({ quote, source })
    .filter(([, text]) => typeof text !== 'string' || text.trim() === '')
    .map(([field]) => field);
  if (missing.length > 0) {
    throw new Error(`evidence is missing its ${missing.join(' and ')}. Pass for example ${EVIDENCE_EXAMPLE}`);
  }
  return {
    quote: withinLimit((quote as string).trim(), 'evidence.quote', EVIDENCE_QUOTE_MAX),
    source: withinLimit((source as string).trim(), 'evidence.source', NOTE_TEXT_MAX),
  };
}

function cleanText(value: unknown, field: string): string | undefined {
  if (typeof value !== 'string') throw new Error(`${field} must be a text, for example ${field}: "Windows 11 only"`);
  return withinLimit(value.trim(), field, NOTE_TEXT_MAX) || undefined;
}

function cleanFiles(value: unknown): string[] | undefined {
  const refuse = (problem: string): never => {
    throw new Error(`files ${problem}. Pass paths from the project root, for example files: ["src/main.ts"]`);
  };
  if (!Array.isArray(value)) return refuse('must be a list');
  const files = value.map((item: unknown) => {
    const path = typeof item === 'string'
      ? item.trim().replaceAll('\\', '/').split('/').filter((part, index) => part !== '.' && (part !== '' || index === 0)).join('/')
      : '';
    if (path === '') return refuse('has an empty path');
    if (path.startsWith('/') || /^[a-z]:/i.test(path)) return refuse(`has an absolute path: ${path}`);
    if (path.split('/').includes('..')) return refuse(`has a path outside the project: ${path}`);
    return withinLimit(path, 'Each path in files', NOTE_TEXT_MAX);
  });
  const unique = [...new Set(files)];
  if (unique.length > NOTE_FILES_MAX) return refuse(`has ${unique.length} paths, at most ${NOTE_FILES_MAX} are kept`);
  return unique.length > 0 ? unique : undefined;
}

function withinLimit(text: string, field: string, max: number): string {
  if (text.length > max) throw new Error(`${field} is ${text.length} characters; at most ${max}. Shorten it and try again.`);
  return text;
}
