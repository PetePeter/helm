export interface MemoryAttachment {
  id: string;
  memoryId: string;
  filename: string;
  contentType?: string;
  sizeBytes: number;
  sha256: string;
  createdAt: number;
}

export type MemoryAttachmentMetadata = MemoryAttachment;

/** The one list of note kinds. What each kind demands: `memory-kind-policy.ts`. */
export const MEMORY_KINDS = ['fact', 'guess', 'idea', 'question', 'deadend'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/** How a record without a kind reads. Never stored, so it can not be set. */
export const UNCHECKED_KIND = 'unchecked';
export const MEMORY_READ_KINDS = [...MEMORY_KINDS, UNCHECKED_KIND] as const;
export type MemoryReadKind = (typeof MEMORY_READ_KINDS)[number];

export function isMemoryKind(value: unknown): value is MemoryKind {
  return typeof value === 'string' && MEMORY_KINDS.includes(value as MemoryKind);
}

export function readKind(record: { kind?: MemoryReadKind }): MemoryReadKind {
  return record.kind ?? UNCHECKED_KIND;
}

/** Why a note is believed: a short quote and where it came from. */
export interface MemoryEvidence {
  quote: string;
  source: string;
}

/** Which session works on an open note, and since when. */
export interface NoteTake {
  sessionId: string;
  at: number;
  /** Last new evidence while it was held; the time limits count from here. */
  evidenceAt?: number;
  /** Who answers for the holder, kept here because the holder may be gone when it is needed. */
  lead?: string;
  /** The holder was told that its time is running out. */
  warnedAt?: number;
}

/** Helm took the note back from this session; its update is still welcome. */
export interface NoteRelease {
  sessionId: string;
  at: number;
  told?: true;
}

/** Returned too often without new evidence: not to be taken until its lead or the user looked at it. */
export interface NoteStuck {
  /** The last session that had it. */
  by: string;
  at: number;
  lead?: string;
  told?: true;
}

/** Why an unchecked note is wrong. Without a session the user said so. */
export interface NoteWrong {
  reason: string;
  at: number;
  sessionId?: string;
  planId?: string;
}

/** The files of a checked note as they were at its check. Counts only while `at` is the note's `verifiedAt`. */
export interface CheckedFiles {
  at: number;
  /** Path as in `files` -> hash of its content. A file that could not be read is absent. */
  hashes: Record<string, string>;
}

/** What a session tried before it put an open note back. */
export interface NoteAttempt {
  text: string;
  sessionId: string;
  at: number;
}

/**
 * Stored record fields this version does not know or cannot read, written back
 * on every save until an update sets them. Keyed by a symbol so that copies carry them while JSON and IPC leave them
 * out: they belong to the file and never reach an MCP reply or the renderer.
 */
export const UNKNOWN_MEMORY_FIELDS = Symbol('unknown memory fields');

export interface MemoryRecord {
  id: string;
  /** Owning Helm session. Legacy records may omit this until migrated. */
  sessionId?: string;
  tldr: string;
  content: string;
  createdAt: number;
  updatedAt: number;
  /**
   * Trim signal, absent until the memory is first read. Deliberately not
   * `updatedAt`: reading a memory is not editing it, and folding the two would
   * make every read look like a fresh authoring. Absent means "never" — which
   * sorts last, not oldest.
   */
  lastAccessedAt?: number;
  /**
   * Owning project. Set ⇒ the memory outlives the session that wrote it, and
   * every later session in the same project can read it. Absent ⇒ the original
   * session-private behaviour, purged with its session.
   */
  projectId?: string;
  /**
   * The plan the writing session had claimed. Stamped at creation because it
   * cannot be reconstructed: a plan's `sessionId` is overwritten by whoever
   * claims it next, so the link only points the wrong way.
   */
  planId?: string;
  /**
   * How many DISTINCT sessions have read this. Not a hit count — an LLM reads a
   * memory into context once and never re-reads it, so frequency measures
   * context loss, not importance. Breadth is one vote per session.
   */
  recallSessionCount?: number;
  /** Dedupes the counter above: every session it counted since this list exists. */
  recallSessionIds?: string[];
  /** The last session counted. Older versions dedupe by this alone. */
  lastRecallSessionId?: string;
  /** Forgotten but not erased: hidden from recall, restored by being read. */
  dormantSince?: number;
  /**
   * Written by an API-tool subagent run, not authored as project knowledge.
   * Lets recall treat run results apart from curated memory.
   */
  agentRun?: boolean;
  /**
   * A summary node: its tldr/content describe, and its links point at the
   * detail and at child summaries — a struct with a description and pointers.
   */
  summary?: boolean;
  /** Absent reads as "unchecked": nobody said what this is, or why to believe it. */
  kind?: MemoryKind;
  evidence?: MemoryEvidence;
  /** Where the note applies. */
  scope?: string;
  /** When it is worth trying again. */
  revisitWhen?: string;
  /** Project-relative paths, forward slashes. */
  files?: string[];
  /**
   * The last check: stamped by Helm from the calling session, never from its
   * arguments. `planId` and `sessionId` above stay the note's creators.
   */
  verifiedAt?: number;
  verifiedByPlanId?: string;
  verifiedBySessionId?: string;
  /** Notes this one is marked as contradicting, on both sides. Kept by `memory-disputes.ts`. */
  disputedWith?: string[];
  /** The session working on this open note. Kept, like the next two, by `plan-notes/note-pool.ts`. */
  taken?: NoteTake;
  /** Oldest first; only ever added to. */
  tried?: NoteAttempt[];
  released?: NoteRelease[];
  /** Returns in a row without new evidence. */
  emptyReturns?: number;
  stuck?: NoteStuck;
  /** The checked note that answers this one. */
  answeredBy?: string;
  /** Who settled this one with it, which need not be who wrote it. */
  answeredBySessionId?: string;
  /** The user's request that asked this, so a retry finds the question instead of asking it twice. */
  userRequestId?: string;
  /** Who first wrote this as a guess; stays when the guess turns out to be a fact or a dead end. */
  guessedBySessionId?: string;
  /** Left out of recall, but kept (`session/unchecked-notes.ts`). */
  wrong?: NoteWrong;
  /** Set by Helm with `verifiedAt`; says whether a file changed since (`plan-notes/file-notes.ts`). */
  checkedFiles?: CheckedFiles;
  attachments: MemoryAttachment[];
  [UNKNOWN_MEMORY_FIELDS]?: Record<string, unknown>;
}

/** What lists and search hits say about a note; the evidence quote takes a full read. */
export interface MemoryNoteDetails
  extends Pick<MemoryRecord, 'scope' | 'revisitWhen' | 'files' | 'planId' | 'sessionId'
    | 'verifiedAt' | 'verifiedByPlanId' | 'verifiedBySessionId' | 'disputedWith' | 'answeredBy'> {
  kind: MemoryReadKind;
  evidenceSource?: string;
  /** The name is only there for sessions: they know each other by it. */
  taken?: NoteTake & { name?: string; minutesLeft?: number };
  stuck?: true;
  /** How often it was put back; what was tried takes a full read. */
  triedCount?: number;
  /** Marked wrong; the reason takes a full read. */
  wrong?: true;
}

/**
 * A record as the memory tools return it: the kind is always spelled out, and
 * the list of readers, which only grows, is left to its count. File hashes tell a session nothing.
 */
export type MemoryView = Omit<MemoryRecord, 'kind' | 'recallSessionIds' | 'checkedFiles'> & { kind: MemoryReadKind };

/** Renderer-safe list item; durable content is fetched only when selected. */
export interface MemorySummary extends MemoryNoteDetails {
  id: string;
  tldr: string;
  createdAt: number;
  updatedAt: number;
  lastAccessedAt?: number;
  projectId?: string;
  recallSessionCount?: number;
  dormantSince?: number;
  agentRun?: boolean;
  summary?: boolean;
  attachmentCount: number;
}

/**
 * Every memory a session owns, plus the edges between them — the whole forest
 * rather than a neighbourhood around one root. Isolated memories appear here
 * with no edges; a rooted traversal could never reach them.
 */
export interface MemoryForest {
  records: MemorySummary[];
  edges: MemoryEdge[];
}

export type MemorySortField = 'created' | 'updated' | 'accessed';

export interface MemoryListOptions {
  sortBy?: MemorySortField;
  order?: 'asc' | 'desc';
  /** Re-admit dormant memories — hidden from recall unless asked for. */
  includeDormant?: boolean;
  /** Also the guesses of closed plans and the notes marked wrong, which recall leaves out: for the user's window and exports. */
  includeSettled?: boolean;
  /** The user looks, not the session: it does not count among the note's readers. */
  byUser?: boolean;
  kind?: MemoryReadKind;
  /** Only these notes. */
  ids?: ReadonlySet<string>;
  /** Notes this plan created or was the last to verify. */
  planId?: string;
  /** Leave out the guesses the calling session may not see yet (`plan-notes/independent-start.ts`). */
  hideGuesses?: boolean;
}

/**
 * What a link says about its two memories. Absent means plain "related" —
 * every edge written before types existed, and any link made without one.
 */
export const MEMORY_EDGE_TYPES = ['supports', 'contradicts', 'part-of', 'example-of', 'supersedes'] as const;
export type MemoryEdgeType = typeof MEMORY_EDGE_TYPES[number];

export function isMemoryEdgeType(value: unknown): value is MemoryEdgeType {
  return typeof value === 'string' && (MEMORY_EDGE_TYPES as readonly string[]).includes(value);
}

export interface MemoryEdge {
  fromId: string;
  toId: string;
  type?: MemoryEdgeType;
}

export interface MemoryState {
  records: MemoryRecord[];
  edges: MemoryEdge[];
}

export type MemoryTraversalStatus = 'record' | 'reference' | 'cycle' | 'missing' | 'depth-limit';

export interface MemoryTraversalEntry {
  id: string;
  depth: number;
  path: string[];
  breadcrumbs: string[];
  status: MemoryTraversalStatus;
  via?: MemoryEdge;
  record?: MemoryRecord;
}

export interface MemoryTraversal {
  rootId: string;
  graphDepth: number;
  entries: MemoryTraversalEntry[];
}

/**
 * A linked memory as `memory_get` reports it: enough to decide whether to
 * fetch it, without paying for its content.
 */
export type MemoryNeighbour = Pick<MemoryView, 'id' | 'tldr' | 'kind'>;

export interface MemoryRecallEntry extends Omit<MemoryTraversalEntry, 'record'> {
  record?: MemoryView | MemoryNeighbour;
}

/** A traversal whose root is whole and whose neighbours are `MemoryNeighbour`s. */
export interface MemoryRecall extends Omit<MemoryTraversal, 'entries'> {
  entries: MemoryRecallEntry[];
  /** Asks the reader to settle an unchecked note, once per session. */
  settle?: string;
}

/** How many hits `memory_search` answers with; the rest are only counted. */
export const MEMORY_SEARCH_LIMIT = 5;

export interface MemorySearchOptions {
  regex?: boolean;
  includeDormant?: boolean;
  /** Also the guesses of closed plans and the notes marked wrong, which recall leaves out: for the user's window and exports. */
  includeSettled?: boolean;
  kind?: MemoryReadKind;
  /** Keep only the best N hits. Absent = every match. */
  limit?: number;
  hideGuesses?: boolean;
}

/** One match: what it is, how well it matched and whose it is. Never its content. */
export interface MemorySearchHit extends MemoryNoteDetails {
  id: string;
  tldr: string;
  score: number;
  projectId?: string;
  /** From a project other than the caller's — knowledge to weigh, not to assume. */
  foreign: boolean;
  /** Set aside: still found here, left out of lists and hints until memory_get wakes it. */
  dormant?: true;
}

export interface MemorySearchResult {
  query: string;
  regex: boolean;
  /** Every match, including the ones `limit` left out of `hits`. */
  matched: number;
  hits: MemorySearchHit[];
}

export type MemoryExportFormat = 'markdown' | 'json';

export interface MemoryAttachmentInput {
  filename: string;
  content: Buffer;
  contentType?: string;
}

export interface MemoryAttachmentTempFile {
  attachment: MemoryAttachment;
  tempPath: string;
}

export function cloneMemoryState(state: MemoryState): MemoryState {
  return {
    records: state.records.map(cloneMemoryRecord),
    edges: state.edges.map((edge) => ({ ...edge })),
  };
}

export function toMemoryView(record: MemoryRecord): MemoryView {
  const { recallSessionIds: _readers, checkedFiles: _hashes, ...view } = record;
  return { ...view, kind: readKind(record) };
}

export function toNoteDetails(record: MemoryRecord): MemoryNoteDetails {
  return {
    kind: readKind(record),
    ...(record.evidence ? { evidenceSource: record.evidence.source } : {}),
    ...(record.scope !== undefined ? { scope: record.scope } : {}),
    ...(record.revisitWhen !== undefined ? { revisitWhen: record.revisitWhen } : {}),
    ...(record.files ? { files: [...record.files] } : {}),
    ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
    ...(record.planId !== undefined ? { planId: record.planId } : {}),
    ...(record.verifiedAt !== undefined ? { verifiedAt: record.verifiedAt } : {}),
    ...(record.verifiedByPlanId !== undefined ? { verifiedByPlanId: record.verifiedByPlanId } : {}),
    ...(record.verifiedBySessionId !== undefined ? { verifiedBySessionId: record.verifiedBySessionId } : {}),
    ...(record.disputedWith ? { disputedWith: [...record.disputedWith] } : {}),
    ...(record.taken ? { taken: { ...record.taken } } : {}),
    ...(record.stuck ? { stuck: true as const } : {}),
    ...(record.tried ? { triedCount: record.tried.length } : {}),
    ...(record.answeredBy !== undefined ? { answeredBy: record.answeredBy } : {}),
    ...(record.wrong ? { wrong: true as const } : {}),
  };
}

/** The renderer-safe projection of a record. One definition, so the list, the
 * forest and the MCP surface can never disagree about what a summary contains. */
export function toMemorySummary(record: MemoryRecord): MemorySummary {
  return {
    id: record.id,
    tldr: record.tldr,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.lastAccessedAt !== undefined ? { lastAccessedAt: record.lastAccessedAt } : {}),
    ...(record.projectId !== undefined ? { projectId: record.projectId } : {}),
    ...(record.recallSessionCount !== undefined ? { recallSessionCount: record.recallSessionCount } : {}),
    ...(record.dormantSince !== undefined ? { dormantSince: record.dormantSince } : {}),
    ...(record.agentRun ? { agentRun: true } : {}),
    ...(record.summary ? { summary: true } : {}),
    ...toNoteDetails(record),
    attachmentCount: record.attachments.length,
  };
}

export function cloneMemoryRecord(record: MemoryRecord): MemoryRecord {
  return {
    ...record,
    ...(record.evidence ? { evidence: { ...record.evidence } } : {}),
    ...(record.files ? { files: [...record.files] } : {}),
    ...(record.disputedWith ? { disputedWith: [...record.disputedWith] } : {}),
    ...(record.taken ? { taken: { ...record.taken } } : {}),
    ...(record.tried ? { tried: record.tried.map((attempt) => ({ ...attempt })) } : {}),
    ...(record.released ? { released: record.released.map((release) => ({ ...release })) } : {}),
    ...(record.stuck ? { stuck: { ...record.stuck } } : {}),
    ...(record.wrong ? { wrong: { ...record.wrong } } : {}),
    ...(record.checkedFiles ? { checkedFiles: { ...record.checkedFiles, hashes: { ...record.checkedFiles.hashes } } } : {}),
    ...(record.recallSessionIds ? { recallSessionIds: [...record.recallSessionIds] } : {}),
    attachments: record.attachments.map((attachment) => ({ ...attachment })),
  };
}

/**
 * The shape each note field must have, shared by loading and saving. Shape
 * only: what a kind demands is asked when a note is written, never when it is
 * read, so a rule can change without making a store unreadable.
 */
export const NOTE_FIELD_SHAPES = {
  evidence: (value) => typeof value === 'object' && value !== null
    && isFilledString((value as MemoryEvidence).quote) && isFilledString((value as MemoryEvidence).source),
  scope: isFilledString,
  revisitWhen: isFilledString,
  files: isFilledStringList,
  verifiedAt: isDate,
  verifiedByPlanId: isFilledString,
  verifiedBySessionId: isFilledString,
} satisfies Partial<Record<keyof MemoryRecord, (value: unknown) => boolean>>;
export type NoteField = keyof typeof NOTE_FIELD_SHAPES;
export const NOTE_FIELDS = Object.keys(NOTE_FIELD_SHAPES) as NoteField[];

/** The pool's fields, the mark of a wrong note and the hashes of a check. Bookkeeping: a broken one is kept in the file as it is and does not cost the note its kind. */
export const POOL_FIELD_SHAPES = {
  taken: isTake,
  tried: (value) => Array.isArray(value) && value.length > 0
    && value.every((item) => isTake(item) && isFilledString((item as Partial<NoteAttempt>).text)),
  released: (value) => Array.isArray(value) && value.length > 0 && value.every(isTake),
  emptyReturns: (value) => Number.isInteger(value) && (value as number) > 0,
  stuck: (value) => typeof value === 'object' && value !== null
    && isFilledString((value as NoteStuck).by) && isDate((value as NoteStuck).at),
  answeredBy: isFilledString,
  answeredBySessionId: isFilledString,
  userRequestId: isFilledString,
  guessedBySessionId: isFilledString,
  wrong: (value) => typeof value === 'object' && value !== null
    && isFilledString((value as NoteWrong).reason) && isDate((value as NoteWrong).at),
  checkedFiles: (value) => typeof value === 'object' && value !== null && isDate((value as CheckedFiles).at)
    && typeof (value as CheckedFiles).hashes === 'object' && (value as CheckedFiles).hashes !== null
    && Object.values((value as CheckedFiles).hashes).every(isFilledString),
} satisfies Partial<Record<keyof MemoryRecord, (value: unknown) => boolean>>;
export const POOL_FIELDS = Object.keys(POOL_FIELD_SHAPES) as Array<keyof typeof POOL_FIELD_SHAPES>;

export function validateMemoryState(state: MemoryState): void {
  if (!state || !Array.isArray(state.records) || !Array.isArray(state.edges)) {
    throw new Error('Memory state must contain records and edges arrays');
  }

  const recordIds = new Set<string>();
  for (const record of state.records) {
    if (!record || typeof record.id !== 'string' || record.id.trim() === '') {
      throw new Error('Memory record id must be a non-empty string');
    }
    if (recordIds.has(record.id)) throw new Error(`Duplicate memory record id: ${record.id}`);
    recordIds.add(record.id);
    if (record.sessionId !== undefined && (typeof record.sessionId !== 'string' || record.sessionId.trim() === '')) {
      throw new Error(`Memory ${record.id} has an invalid owning session`);
    }
    if (typeof record.tldr !== 'string' || typeof record.content !== 'string') {
      throw new Error(`Memory ${record.id} must contain string tldr and content`);
    }
    if (!isFiniteNumber(record.createdAt) || !isFiniteNumber(record.updatedAt)) {
      throw new Error(`Memory ${record.id} has invalid timestamps`);
    }
    if (record.lastAccessedAt !== undefined && !isFiniteNumber(record.lastAccessedAt)) {
      throw new Error(`Memory ${record.id} has an invalid lastAccessedAt`);
    }
    if (record.kind !== undefined && !isMemoryKind(record.kind)) {
      throw new Error(`Memory ${record.id} has an invalid kind`);
    }
    if (record.kind === 'idea' && !record.projectId) {
      throw new Error(`Idea memory ${record.id} must be project-scoped`);
    }
    for (const field of NOTE_FIELDS) {
      if (record[field] !== undefined && !NOTE_FIELD_SHAPES[field](record[field])) {
        throw new Error(`Memory ${record.id} has an invalid ${field}`);
      }
    }
    for (const field of POOL_FIELDS) {
      if (record[field] !== undefined && !POOL_FIELD_SHAPES[field](record[field])) {
        throw new Error(`Memory ${record.id} has an invalid ${field}`);
      }
    }
    for (const field of ['recallSessionIds', 'disputedWith'] as const) {
      if (record[field] !== undefined && !isFilledStringList(record[field])) {
        throw new Error(`Memory ${record.id} has an invalid ${field}`);
      }
    }
    for (const field of ['projectId', 'planId', 'lastRecallSessionId'] as const) {
      const value = record[field];
      if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
        throw new Error(`Memory ${record.id} has an invalid ${field}`);
      }
    }
    for (const field of ['dormantSince', 'recallSessionCount'] as const) {
      const value = record[field];
      if (value !== undefined && !isFiniteNumber(value)) {
        throw new Error(`Memory ${record.id} has an invalid ${field}`);
      }
    }
    if (!Array.isArray(record.attachments)) throw new Error(`Memory ${record.id} has invalid attachments`);

    const attachmentIds = new Set<string>();
    for (const attachment of record.attachments) {
      validateMemoryAttachment(attachment, record.id);
      if (attachmentIds.has(attachment.id)) throw new Error(`Duplicate attachment id: ${attachment.id}`);
      attachmentIds.add(attachment.id);
    }
  }

  const edgeKeys = new Set<string>();
  for (const edge of state.edges) {
    if (!edge || typeof edge.fromId !== 'string' || edge.fromId.trim() === ''
      || typeof edge.toId !== 'string' || edge.toId.trim() === '') {
      throw new Error('Memory edge endpoints must be non-empty strings');
    }
    if (edge.type !== undefined && !isMemoryEdgeType(edge.type)) {
      throw new Error(`Unknown memory edge type: ${String(edge.type)}`);
    }
    const key = `${edge.fromId}\u0000${edge.toId}`;
    if (edgeKeys.has(key)) throw new Error(`Duplicate memory edge: ${edge.fromId} -> ${edge.toId}`);
    edgeKeys.add(key);
  }
}

function validateMemoryAttachment(attachment: MemoryAttachment, memoryId: string): void {
  if (!attachment || typeof attachment.id !== 'string' || attachment.id.trim() === '') {
    throw new Error(`Memory ${memoryId} has an invalid attachment id`);
  }
  if (attachment.memoryId !== memoryId) throw new Error(`Attachment ${attachment.id} belongs to another memory`);
  if (typeof attachment.filename !== 'string' || attachment.filename.trim() === '') {
    throw new Error(`Attachment ${attachment.id} has an invalid filename`);
  }
  if (attachment.contentType !== undefined && typeof attachment.contentType !== 'string') {
    throw new Error(`Attachment ${attachment.id} has an invalid MIME type`);
  }
  if (!Number.isSafeInteger(attachment.sizeBytes) || attachment.sizeBytes < 0) {
    throw new Error(`Attachment ${attachment.id} has an invalid size`);
  }
  if (typeof attachment.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(attachment.sha256)) {
    throw new Error(`Attachment ${attachment.id} has an invalid SHA-256 hash`);
  }
  if (!isFiniteNumber(attachment.createdAt)) throw new Error(`Attachment ${attachment.id} has an invalid timestamp`);
}

function isTake(value: unknown): boolean {
  return typeof value === 'object' && value !== null
    && isFilledString((value as NoteTake).sessionId) && isDate((value as NoteTake).at)
    && ((value as NoteTake).evidenceAt === undefined || isDate((value as NoteTake).evidenceAt));
}

function isFilledString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

export function isFilledStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(isFilledString);
}

/** A finite number can still lie outside what a Date holds, and formatting that throws. */
function isDate(value: unknown): value is number {
  return typeof value === 'number' && !Number.isNaN(new Date(value).getTime());
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
