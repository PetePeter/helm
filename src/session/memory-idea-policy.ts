import { isMemoryKind, type MemoryRecord } from '../types/memory.js';

export const IDEA_CONTENT_MAX_BYTES = 8_192;

/** Ideas are deliberately absent from every automatic fact-recall path. */
export function isGeneralMemoryCandidate(record: Pick<MemoryRecord, 'kind'>): boolean {
  return record.kind !== 'idea';
}

/** The ring prefix is supplied by the hook layer to keep its policy canonical. */
export function getRingMemoryRequests(records: readonly MemoryRecord[], prefix: string): string[] {
  return records
    .filter(isGeneralMemoryCandidate)
    .map((record) => record.tldr)
    .filter((tldr) => tldr.startsWith(prefix));
}

/** What a memory must satisfy to be written as this kind; ordinary memories have no rules. */
export function assertMemoryKindRules(kind: unknown, content: string, projectId: string | null): void {
  if (kind === undefined) return;
  if (!isMemoryKind(kind)) throw new Error('kind must be one of: idea');
  if (!projectId) throw new Error('An idea memory requires a project-scoped session');
  if (new TextEncoder().encode(content).byteLength > IDEA_CONTENT_MAX_BYTES) {
    throw new Error(`Idea content must be at most ${IDEA_CONTENT_MAX_BYTES} UTF-8 bytes`);
  }
}
