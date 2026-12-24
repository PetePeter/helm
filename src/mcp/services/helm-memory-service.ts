import { readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { MemoryAttachmentManager } from '../../session/memory-attachment-manager.js';
import type { ArtifactTempRegistry } from '../../session/artifact-temp-registry.js';
import { MemoryExporter } from '../../session/memory-exporter.js';
import { MemoryManager, type CreateMemoryInput, type UpdateMemoryInput } from '../../session/memory-manager.js';
import { GUESS_FIRST } from '../../session/plan-notes/independent-start.js';
import type { NotePool, TakeResult } from '../../session/plan-notes/note-pool.js';
import { SETTLE_QUESTION } from '../../session/unchecked-notes.js';
import { openGuesses } from '../../session/closed-plan-notes.js';
import { toMemorySummary, toMemoryView } from '../../types/memory.js';
import type {
  MemoryAttachment,
  MemoryAttachmentTempFile,
  MemoryExportFormat,
  MemoryForest,
  MemoryEdgeType,
  MemoryListOptions,
  MemorySearchHit,
  MemorySearchOptions,
  MemorySearchResult,
  MemoryRecord,
  MemorySummary,
  MemoryTraversal,
  MemoryView,
  NoteTake,
} from '../../types/memory.js';

const MCP_FILE_MAX_BYTES = 10 * 1024 * 1024;

/** A memory should hold one idea; past this it is probably several. Advisory only. */
export const ATOM_SOFT_LIMIT = 300;
const SIMILAR_LIMIT = 5;

/**
 * What writing a memory returns to an AI: the record, the closest memories it
 * should consider linking, and a nudge when it is too big to be one idea.
 */
export type WrittenMemory = MemoryView & { similar: MemorySearchHit[]; atomHint?: string };

export interface MemoryExportResult {
  format: MemoryExportFormat;
  content: string;
  graphDepth: number;
  rootId?: string;
}

/** Session-scoped MCP facade for durable memories and their binary attachments. */
export class HelmMemoryService {
  constructor(
    private readonly memoryManager: MemoryManager,
    private readonly attachmentManager: MemoryAttachmentManager,
    private readonly tempRegistry?: ArtifactTempRegistry,
    /**
     * Given when the callers are sessions, not the user: they take notes from
     * the pool, and do not see the others' guesses before they wrote their own.
     */
    private readonly pool?: NotePool,
  ) {}

  private get hideGuesses(): boolean {
    return this.pool !== undefined;
  }

  private named<T extends { taken?: NoteTake }>(note: T): T {
    return this.pool?.named(note) ?? note;
  }

  /** Every call that names a note comes through here, or its text would leak by id. */
  private refuseHeldBack(sessionId: string, ...ids: string[]): void {
    if (this.hideGuesses && ids.some((id) => this.memoryManager.isHeldBack(sessionId, id))) throw new Error(GUESS_FIRST);
  }

  private requirePool(): NotePool {
    if (!this.pool) throw new Error('The note pool is not available.');
    return this.pool;
  }

  takeNote(sessionId: string, id: string): TakeResult {
    return this.requirePool().take(sessionId, id);
  }

  releaseNote(sessionId: string, id: string, outcome: { tried: string } | { answeredBy: string }): MemoryView {
    const pool = this.requirePool();
    return toMemoryView('tried' in outcome
      ? pool.putBack(sessionId, id, outcome.tried)
      : pool.answer(sessionId, id, outcome.answeredBy));
  }

  listMemorySummaries(sessionId: string, options: MemoryListOptions = {}): MemorySummary[] {
    return this.memoryManager.listRecordsForSession(sessionId, { ...options, hideGuesses: this.hideGuesses })
      .map((record) => this.named(toMemorySummary(record)));
  }

  /** Guesses of a plan that nobody proved, dropped or set aside. */
  countOpenGuesses(planId: string): number {
    return openGuesses(this.memoryManager.listPlanRecords(planId)).length;
  }

  /** Every owned memory plus the edges between them — what the canvas draws. */
  graphAllMemories(sessionId: string): MemoryForest {
    return this.memoryManager.forestForSession(sessionId, { hideGuesses: this.hideGuesses });
  }

  getMemoryRecord(sessionId: string, id: string): MemoryRecord | null {
    return this.memoryManager.getRecordForSession(sessionId, id, { byUser: !this.pool });
  }

  /** One memory and its neighbourhood. The read is recorded; asking for a dormant memory by id wakes it. */
  getMemory(sessionId: string, id: string, graphDepth = 0): (MemoryTraversal & { settle?: string }) | null {
    this.refuseHeldBack(sessionId, id);
    // Asked before the read is recorded: that is what tells a first read from a later one.
    const ask = this.memoryManager.shouldAskToSettle(sessionId, id);
    const traversal = this.memoryManager.readForSession(sessionId, id, graphDepth, this.hideGuesses);
    return traversal && ask ? { ...traversal, settle: SETTLE_QUESTION } : traversal;
  }

  createMemory(sessionId: string, input: CreateMemoryInput): MemoryRecord {
    return this.memoryManager.createForSession(sessionId, input);
  }

  /** The MCP write: the record plus the linking prompt that grows the graph. */
  createLinkableMemory(sessionId: string, input: CreateMemoryInput): WrittenMemory {
    const record = this.createMemory(sessionId, input);
    return {
      ...toMemoryView(record),
      similar: this.memoryManager.similarForSession(sessionId, record.id, SIMILAR_LIMIT, this.hideGuesses),
      ...(record.content.length > ATOM_SOFT_LIMIT
        ? { atomHint: `content is ${record.content.length} chars; one idea is usually under ${ATOM_SOFT_LIMIT}. Consider splitting it into linked memories.` }
        : {}),
    };
  }

  updateMemory(
    sessionId: string,
    id: string,
    updates: UpdateMemoryInput,
    expectedUpdatedAt?: number,
  ): MemoryView | null {
    this.refuseHeldBack(sessionId, id);
    const record = this.memoryManager.updateForSession(sessionId, id, updates, expectedUpdatedAt);
    return record && toMemoryView(record);
  }

  deleteMemory(sessionId: string, id: string): boolean {
    this.refuseHeldBack(sessionId, id);
    return this.memoryManager.deleteForSession(sessionId, id);
  }

  setMemoryDormant(sessionId: string, id: string, dormant: boolean): boolean {
    this.refuseHeldBack(sessionId, id);
    return this.memoryManager.setDormantForSession(sessionId, id, dormant);
  }

  searchMemories(sessionId: string, query: string, options: MemorySearchOptions = {}): MemorySearchResult {
    const result = this.memoryManager.searchForSession(sessionId, query, { ...options, hideGuesses: this.hideGuesses });
    return { ...result, hits: result.hits.map((hit) => this.named(hit)) };
  }

  graphMemory(sessionId: string, rootId: string, graphDepth = 0): MemoryTraversal | null {
    this.refuseHeldBack(sessionId, rootId);
    return this.memoryManager.getForSession(sessionId, rootId, graphDepth, this.hideGuesses);
  }

  exportMemories(
    sessionId: string,
    format: MemoryExportFormat,
    rootId?: string,
    graphDepth = 0,
  ): MemoryExportResult {
    const records = rootId
      ? [this.requireMemory(sessionId, rootId)]
      : this.memoryManager.listRecordsForSession(sessionId, { includeSettled: true, hideGuesses: this.hideGuesses });
    const traversals = records
      .map((record) => this.memoryManager.getForSession(sessionId, record.id, graphDepth, this.hideGuesses))
      .filter((traversal): traversal is MemoryTraversal => traversal !== null);

    const content = rootId
      ? this.formatTraversal(traversals[0]!, format)
      : this.formatTraversals(traversals, format);
    return {
      format,
      content,
      graphDepth,
      ...(rootId ? { rootId } : {}),
    };
  }

  linkMemory(sessionId: string, fromId: string, toId: string, type?: MemoryEdgeType): boolean {
    this.refuseHeldBack(sessionId, fromId, toId);
    return this.memoryManager.linkForSession(sessionId, fromId, toId, type);
  }

  unlinkMemory(sessionId: string, fromId: string, toId: string): boolean {
    this.refuseHeldBack(sessionId, fromId, toId);
    return this.memoryManager.unlinkForSession(sessionId, fromId, toId);
  }

  addMemoryAttachment(
    sessionId: string,
    memoryId: string,
    input: { filePath: string; filename: string; contentType?: string },
  ): MemoryAttachment {
    this.requireMemory(sessionId, memoryId);
    const content = readMemoryInputFile(input.filePath);
    return this.memoryManager.addAttachmentForSession(sessionId, memoryId, {
      filename: input.filename,
      content,
      ...(input.contentType ? { contentType: input.contentType } : {}),
    });
  }

  listMemoryAttachments(sessionId: string, memoryId: string): MemoryAttachment[] {
    this.requireMemory(sessionId, memoryId);
    return this.attachmentManager.list(memoryId);
  }

  getMemoryAttachment(sessionId: string, memoryId: string, attachmentId: string): MemoryAttachmentTempFile {
    const memory = this.requireMemory(sessionId, memoryId);
    const attachment = memory.attachments.find((item) => item.id === attachmentId);
    if (!attachment) throw new Error(`Attachment not found: ${attachmentId}`);
    const tempFile = this.attachmentManager.getToTempFile(attachment);
    this.tempRegistry?.record(sessionId, tempFile.tempPath);
    return tempFile;
  }

  deleteMemoryAttachment(sessionId: string, memoryId: string, attachmentId: string): boolean {
    this.requireMemory(sessionId, memoryId);
    return this.memoryManager.deleteAttachmentForSession(sessionId, memoryId, attachmentId);
  }

  private requireMemory(sessionId: string, id: string): MemoryRecord {
    this.refuseHeldBack(sessionId, id);
    const memory = this.getMemoryRecord(sessionId, id);
    if (!memory) throw new Error(`Memory not found: ${id}`);
    return memory;
  }

  private formatTraversal(traversal: MemoryTraversal, format: MemoryExportFormat): string {
    return format === 'markdown' ? MemoryExporter.toMarkdown(traversal) : MemoryExporter.toJSON(traversal);
  }

  private formatTraversals(traversals: MemoryTraversal[], format: MemoryExportFormat): string {
    if (format === 'markdown') return traversals.map((traversal) => MemoryExporter.toMarkdown(traversal)).join('\n');
    const values = traversals.map((traversal) => JSON.parse(MemoryExporter.toJSON(traversal)) as unknown);
    return `${JSON.stringify(values, null, 2)}\n`;
  }
}

function readMemoryInputFile(filePath: string): Buffer {
  if (!isAbsolute(filePath)) throw new Error('filePath must be an absolute path');
  const fileStat = statSync(filePath);
  if (!fileStat.isFile()) throw new Error('filePath must point to a regular file');
  if (fileStat.size > MCP_FILE_MAX_BYTES) throw new Error('File exceeds 10MB size limit');
  return readFileSync(filePath);
}
