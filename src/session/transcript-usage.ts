/**
 * Read how full a CLI's context is from the JSONL log the CLI itself writes.
 *
 * Why the log: Helm hosts an API tool's loop and sees the server's `usage`
 * first-hand, but a CLI in a PTY reports nothing. Its transcript does — Claude
 * stamps `usage` on every reply and Codex emits a `token_count` event — so the
 * same badge can be filled without asking the CLI anything.
 *
 * Copilot logs a `session.usage_record` per model request in its event log.
 * (Its `session.usage_info` snapshot is ephemeral — never written to disk.)
 */

import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { ChatTurnUsage } from './chat/chat-bridge.js';

export type Json = Record<string, unknown>;

/** Enough to hold the last reply even behind a large tool result; logs run to hundreds of MB. */
const TAIL_BYTES = 1024 * 1024;

/**
 * Where the search starts. The last reply is nearly always within the last few
 * KB, so reading the whole 1 MB tail (a 1 MB read, decode and split) per look is
 * mostly waste; the window widens only when a narrower one holds no usage.
 */
const FIRST_WINDOW_BYTES = 64 * 1024;

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function obj(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined;
}

/** Claude: the request's fresh + cached prompt, plus the reply it produced. */
function claudeUsage(line: Json): ChatTurnUsage | undefined {
  // A sub-agent's reply measures the sub-agent's context, not this session's.
  return line.isSidechain ? undefined : claudeReplyUsage(line);
}

/** Any Claude reply's context, sub-agent replies included (they live in their own files). */
export function claudeReplyUsage(line: Json): ChatTurnUsage | undefined {
  if (line.type !== 'assistant') return undefined;
  const usage = obj(obj(line.message)?.usage);
  if (!usage) return undefined;
  const contextTokens =
    num(usage.input_tokens) + num(usage.cache_creation_input_tokens) + num(usage.cache_read_input_tokens) + num(usage.output_tokens);
  return contextTokens > 0 ? { contextTokens } : undefined;
}

/** Codex: `last_token_usage` is the latest request; `total_token_usage` is the running bill. */
export function codexUsage(line: Json): ChatTurnUsage | undefined {
  const payload = obj(line.payload);
  if (line.type !== 'event_msg' || payload?.type !== 'token_count') return undefined;
  const info = obj(payload.info);
  const contextTokens = num(obj(info?.last_token_usage)?.total_tokens);
  if (contextTokens <= 0) return undefined;
  const contextWindow = num(info?.model_context_window);
  return { contextTokens, ...(contextWindow > 0 ? { contextWindow } : {}) };
}

/** Copilot: `inputTokens` is the whole prompt sent (cache reads included); `maxPromptTokens` its ceiling. */
function copilotUsage(line: Json): ChatTurnUsage | undefined {
  // Sub-agent calls land in the same file, tagged with the sub-agent's id.
  if (copilotSubagentId(line)) return undefined;
  return copilotRecordUsage(line);
}

/** The sub-agent a Copilot line belongs to, if any. */
export function copilotSubagentId(line: Json): string | undefined {
  if (typeof line.agentId === 'string' && line.agentId) return line.agentId;
  const usage = obj(obj(line.data)?.usage);
  return usage?.interactionType === 'conversation-subagent' && typeof usage.parentToolCallId === 'string'
    ? usage.parentToolCallId
    : undefined;
}

/** A Copilot `session.usage_record`'s context, whoever made the call. */
export function copilotRecordUsage(line: Json): ChatTurnUsage | undefined {
  if (line.type !== 'session.usage_record') return undefined;
  const usage = obj(obj(line.data)?.usage);
  const inputTokens = num(usage?.inputTokens);
  const contextWindow = num(usage?.maxPromptTokens);
  if (inputTokens <= 0 || contextWindow <= 0) return undefined;
  return { contextTokens: inputTokens + num(usage?.outputTokens), contextWindow };
}

const READERS = [claudeUsage, codexUsage, copilotUsage];

export type TranscriptUsageResult =
  | { status: 'usage'; usage: ChatTurnUsage; measuredAtIso?: string }
  | { status: 'no-usage' }
  | { status: 'unavailable' };

function measuredAtIso(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** The windows to try, narrowest first, ending at `maxBytes`. */
function tailWindows(maxBytes: number): number[] {
  const windows: number[] = [];
  for (let size = Math.min(FIRST_WINDOW_BYTES, maxBytes); size < maxBytes; size *= 4) windows.push(size);
  windows.push(maxBytes);
  return windows;
}

interface Tail {
  lines: string[];
  /** The window reached the start of the file, so a wider one would see nothing new. */
  wholeFile: boolean;
}

function toTail(buffer: Buffer, start: number): Tail {
  const lines = buffer.toString('utf8').split(/\r?\n/);
  // A line cut by the window's start is dropped.
  return { lines: start > 0 ? lines.slice(1) : lines, wholeFile: start === 0 };
}

function readTail(path: string, maxBytes: number): Tail {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    const read = readSync(fd, buffer, 0, buffer.length, start);
    return toTail(buffer.subarray(0, read), start);
  } finally {
    closeSync(fd);
  }
}

async function readTailAsync(path: string, maxBytes: number): Promise<Tail> {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return toTail(buffer.subarray(0, bytesRead), start);
  } finally {
    await handle.close();
  }
}

/** The last `maxBytes` of a file as lines; a line cut by the window's start is dropped. */
export function tailLines(path: string, maxBytes: number): string[] {
  return readTail(path, maxBytes).lines;
}

/** The newest usage in these lines, scanning backwards. */
function usageInLines(lines: string[]): TranscriptUsageResult {
  for (let i = lines.length - 1; i >= 0; i--) {
    let line: Json | undefined;
    try {
      line = obj(JSON.parse(lines[i]));
    } catch {
      continue; // blank, or a final line torn mid-write
    }
    if (!line) continue;
    for (const read of READERS) {
      const usage = read(line);
      if (usage) {
        const measuredAt = measuredAtIso(line.timestamp);
        return { status: 'usage', usage, ...(measuredAt ? { measuredAtIso: measuredAt } : {}) };
      }
    }
  }
  return { status: 'no-usage' };
}

/**
 * Read the latest usage in a bounded transcript tail and preserve its timestamp.
 * A narrower window's lines are a suffix of a wider one's, so the first window
 * holding any usage holds the same newest usage the whole tail would.
 */
export function readTranscriptUsageDetails(path: string | undefined, tailBytes = TAIL_BYTES): TranscriptUsageResult {
  if (!path) return { status: 'unavailable' };
  let result: TranscriptUsageResult = { status: 'no-usage' };
  for (const window of tailWindows(tailBytes)) {
    let tail: Tail;
    try {
      tail = readTail(path, window);
    } catch {
      return { status: 'unavailable' };
    }
    result = usageInLines(tail.lines);
    if (result.status === 'usage' || tail.wholeFile) break;
  }
  return result;
}

/** `readTranscriptUsageDetails` without blocking the event loop on the file. */
export async function readTranscriptUsageDetailsAsync(
  path: string | undefined,
  tailBytes = TAIL_BYTES,
): Promise<TranscriptUsageResult> {
  if (!path) return { status: 'unavailable' };
  let result: TranscriptUsageResult = { status: 'no-usage' };
  for (const window of tailWindows(tailBytes)) {
    let tail: Tail;
    try {
      tail = await readTailAsync(path, window);
    } catch {
      return { status: 'unavailable' };
    }
    result = usageInLines(tail.lines);
    if (result.status === 'usage' || tail.wholeFile) break;
  }
  return result;
}

/** Chat-badge API: unreadable transcripts and logs without usage have no badge. */
export function readTranscriptUsage(path: string | undefined, tailBytes = TAIL_BYTES): ChatTurnUsage | undefined {
  const result = readTranscriptUsageDetails(path, tailBytes);
  return result.status === 'usage' ? result.usage : undefined;
}
