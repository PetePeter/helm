/**
 * Reduce a CLI's JSONL conversation log to compact markdown a fresh session
 * can read back — the engine behind quick compact and CLI switch.
 *
 * Why strip rather than summarise: measured on a 157k-token Claude session,
 * stripping landed at 62k with full recall, while /compact (47–56k) and a
 * local-model fold (56k) both lost exact details. What goes is what a
 * successor never needs: thinking (only matters inside the turn that made
 * it), bulky tool output (re-readable from disk) and injected hook chatter.
 * What stays: every prompt, every reply, one line per tool call, and errors.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { open as openAsync } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { StringDecoder } from 'node:string_decoder';
import type { SessionInfo } from '../types/session.js';
import { writeLargeTextTempFile } from './large-text-temp-file.js';
import { HEARTBEAT_OPEN } from './keep-warm-prompt.js';
import { logger } from '../utils/logger.js';

const TOOL_ARGS_MAX = 200;
const ERROR_MAX = 300;

export type Block = Record<string, unknown>;
/** One parsed JSONL record of a CLI's log. */
export type Line = Record<string, unknown>;

/** Injected wrappers a successor should never see as conversation. */
const NOISE_PREFIXES = ['<local-command', '<command-', '<environment_context', '<user_instructions', '<permissions'];

/**
 * Helm plumbing baked into the log. It names the OLD session's ids (sender,
 * reply target, temp files), so a successor that reads it back replies to a
 * dead session. Wrappers go; the human text they carried stays.
 */
const HELM_PLUMBING: RegExp[] = [
  /\[(HELM_[A-Z_]*(?:RULES|MODE))\][\s\S]*?\[\/\1\]/g, // injected instruction blocks, whole
  /\{"type":"inter_llm_message"[^{}]*\}/g, // envelope JSON
  /\[HEARTBEAT_START\][\s\S]*?\[HEARTBEAT_END\]/gi, // keep-warm pings, whole (markers from keep-warm-prompt.ts)
  /\[\/?HELM_[A-Z_]*(?:[:\s][^\]\n]*)?\]/g, // any remaining tag, e.g. [HELM_MSG: …reply to "<old id>"…]
];

/** Whole lines injected by hooks or Helm delivery. The large-text notice no longer says "Delete the temp file…"
 *  (Helm sweeps those files itself); the line stays here for transcripts written before that change. */
const PLUMBING_LINE =
  /^\s*(?:\[HELM_(?:MISSION|MESS)\]|possibly related: |Startable plan here: |\S+ hook additional context:|Stop hook feedback:|\S+ hook blocking error|A large .+ was written to a Helm temp file\.|Read the full file at: |Delete the temp file after processing\.|Helm deletes this file itself|Your AIAGENT state is unset)/;

/** A keep-warm ping, whole line: the ping itself is Helm plumbing, not conversation.
 *  `{Esc}` is the sequence token that clears half-typed input before the marker. */
const HEARTBEAT_LINE = /^\s*(?:\{Esc\})?\[HEARTBEAT_START\]/i;

export function cleanText(text: string): string {
  const dropLines = (s: string) => s.split('\n').filter(line => !(PLUMBING_LINE.test(line) || HEARTBEAT_LINE.test(line))).join('\n');
  // Lines are dropped both before tag removal (some are identified by their
  // tag) and after (some only start a line once an envelope is stripped off).
  let out = dropLines(text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ''));
  for (const re of HELM_PLUMBING) out = out.replace(re, '');
  return dropLines(out).trim();
}

export function isNoise(text: string): boolean {
  // A keep-warm ping is plumbing, not conversation: a marked ping drops as a wrapped
  // block (PLUMBING_LINE / HELM_PLUMBING), and one that starts with the marker drops
  // even when its pair is unclosed. Every ping carries the pair, whatever its text.
  const p = text.toLowerCase();
  return p.startsWith(HEARTBEAT_OPEN.toLowerCase())
    || NOISE_PREFIXES.some(n => text.startsWith(n));
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function toolLine(name: unknown, args: unknown): string {
  const argText = typeof args === 'string' ? args : JSON.stringify(args ?? {});
  return `- tool: ${String(name)} ${clip(argText, TOOL_ARGS_MAX)}`;
}

export function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(b => (typeof (b as Block)?.text === 'string' ? (b as Block).text as string : '')).join(' ');
}

const READ_CHUNK_BYTES = 16 * 1024 * 1024;

/** Yield a file's lines chunk by chunk — logs can exceed V8's ~512 MB string cap. */
function* readLines(path: string): Generator<string> {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(READ_CHUNK_BYTES);
    const decoder = new StringDecoder('utf8');
    let tail = '';
    let read: number;
    while ((read = readSync(fd, buffer, 0, READ_CHUNK_BYTES, null)) > 0) {
      const parts = (tail + decoder.write(buffer.subarray(0, read))).split(/\r?\n/);
      tail = parts.pop() ?? '';
      yield* parts;
    }
    yield tail + decoder.end();
  } finally {
    closeSync(fd);
  }
}

function parseLine(raw: string): Line | null {
  if (!raw.trim()) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value as Line : null;
  } catch {
    // A torn final line (log mid-write) or foreign noise — skip, never fail.
    return null;
  }
}

export function parse(rawLines: Iterable<string>): Line[] {
  const lines: Line[] = [];
  for (const raw of rawLines) {
    const line = parseLine(raw);
    if (line) lines.push(line);
  }
  return lines;
}

class MarkdownOut {
  private readonly parts: string[] = [];
  private role: string | null = null;

  add(role: 'User' | 'Assistant' | 'Earlier summary', text: string): void {
    if (!text) return;
    if (role !== this.role) {
      this.parts.push(`\n## ${role}\n`);
      this.role = role;
    }
    this.parts.push(text);
  }

  toString(): string {
    return this.parts.join('\n').trim() + '\n';
  }
}

/**
 * A stripper is a generator that yields once per record and returns the
 * markdown. Run to completion (`runSync`) it is the plain synchronous strip;
 * driven by `CooperativeSlicer` it lets a multi-hundred-MB log be stripped
 * without ever holding the event loop for more than a few milliseconds. One
 * implementation serves both, so the two cannot drift apart.
 */
type Stripper = (lines: Line[]) => Generator<void, string, void>;

function runSync(steps: Generator<void, string, void>): string {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

function* stripClaude(lines: Line[]): Generator<void, string, void> {
  // Only what the model sees: everything after the last compaction boundary.
  let start = 0;
  lines.forEach((l, i) => {
    if (l.type === 'system' && l.subtype === 'compact_boundary') start = i + 1;
  });

  const out = new MarkdownOut();
  for (const l of lines.slice(start)) {
    yield;
    if ((l.type !== 'user' && l.type !== 'assistant') || l.isMeta) continue;
    const content = (l.message as Block | undefined)?.content;

    if (l.type === 'user' && l.isCompactSummary) {
      out.add('Earlier summary', cleanText(resultText(content) || String(content ?? '')));
      continue;
    }
    if (typeof content === 'string') {
      const text = cleanText(content);
      if (!isNoise(text)) out.add(l.type === 'user' ? 'User' : 'Assistant', text);
      continue;
    }
    if (!Array.isArray(content)) continue;

    for (const block of content as Block[]) {
      if (block.type === 'text' && typeof block.text === 'string') {
        const text = cleanText(block.text);
        if (!isNoise(text)) out.add(l.type === 'user' ? 'User' : 'Assistant', text);
      } else if (block.type === 'tool_use') {
        out.add('Assistant', toolLine(block.name, block.input));
      } else if (block.type === 'tool_result' && block.is_error) {
        out.add('Assistant', `- error: ${clip(resultText(block.content), ERROR_MAX)}`);
      }
    }
  }
  return out.toString();
}

function* stripCodex(lines: Line[]): Generator<void, string, void> {
  // Codex's `compacted` summary is encrypted, so unlike Claude and Copilot the
  // whole history is kept — the pre-compaction turns are the only readable record.
  const out = new MarkdownOut();
  // response_item is the canonical record; event_msg repeats it for the TUI.
  for (const l of lines) {
    yield;
    if (l.type !== 'response_item') continue;
    const p = (l.payload ?? {}) as Block;

    if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
      const text = cleanText(Array.isArray(p.content)
        ? p.content
          .filter((b): b is Block => Boolean(b && typeof b === 'object'))
          .filter(b => b.type === 'input_text' || b.type === 'output_text')
          .map(b => typeof b.text === 'string' ? b.text : '')
          .join(' ')
        : resultText(p.content));
      if (text && !isNoise(text)) out.add(p.role === 'user' ? 'User' : 'Assistant', text);
    } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
      out.add('Assistant', toolLine(p.name, p.arguments ?? p.input));
    }
  }
  return out.toString();
}

function* stripCopilot(lines: Line[]): Generator<void, string, void> {
  // Only what the model sees: everything after the last compaction, which carries its summary.
  let start = 0;
  let summary = '';
  lines.forEach((l, i) => {
    const d = (l.data ?? {}) as Block;
    if (l.type === 'session.compaction_complete' && d.success !== false) {
      start = i + 1;
      summary = typeof d.summaryContent === 'string' ? d.summaryContent.trim() : '';
    }
  });

  const out = new MarkdownOut();
  out.add('Earlier summary', summary);
  for (const l of lines.slice(start)) {
    yield;
    const d = (l.data ?? {}) as Block;
    if (d.parentToolCallId) continue; // sub-agent chatter; the parent already logs the call
    if (l.type === 'user.message') {
      // content is what the user typed; transformedContent adds Copilot's injected context.
      const text = cleanText(String(d.content ?? ''));
      if (!isNoise(text)) out.add('User', text);
    } else if (l.type === 'assistant.message') {
      const text = cleanText(String(d.content ?? ''));
      if (!isNoise(text)) out.add('Assistant', text);
      for (const req of (Array.isArray(d.toolRequests) ? d.toolRequests : []) as Block[]) {
        out.add('Assistant', toolLine(req.name, req.arguments));
      }
    } else if (l.type === 'tool.execution_complete' && d.success === false) {
      out.add('Assistant', `- error: ${clip(String((d.error as Block | undefined)?.message ?? ''), ERROR_MAX)}`);
    }
  }
  return out.toString();
}

export type TranscriptFormat = 'claude' | 'codex' | 'copilot';

export function detectFormat(lines: Line[]): TranscriptFormat {
  if (lines.some(l => l.type === 'response_item' || l.type === 'session_meta')) return 'codex';
  // Only Copilot names its records `<area>.<event>`. Any of them will do: the
  // tail of a log, which is all auto memory reads, holds no `session.` record.
  if (lines.some(l => typeof l.type === 'string' && l.type.includes('.'))) return 'copilot';
  return 'claude';
}

const STRIPPERS: Record<TranscriptFormat, Stripper> = {
  claude: stripClaude,
  codex: stripCodex,
  copilot: stripCopilot,
};

/** Strip a Claude Code, Codex or Copilot CLI JSONL transcript to markdown. Format is auto-detected. */
export function stripTranscript(jsonl: string): string {
  const lines = parse(jsonl.split(/\r?\n/));
  return runSync(STRIPPERS[detectFormat(lines)](lines));
}

/**
 * Keeps CPU-bound work from monopolising the event loop: call `due()` after each
 * unit of work and `await yield()` when it says so. A slice of a few ms is
 * invisible to input and IPC; the same work in one go is a visible freeze.
 */
export class CooperativeSlicer {
  private sliceStart = performance.now();

  constructor(private readonly sliceMs = 8) {}

  due(): boolean {
    return performance.now() - this.sliceStart >= this.sliceMs;
  }

  async yield(): Promise<void> {
    await nextTurn();
    this.sliceStart = performance.now();
  }
}

const DEFAULT_CHUNK_BYTES = 1024 * 1024;

/**
 * The first `upTo` bytes of a file as chunks, read without blocking. Bounded so
 * a snapshot is of the log AS OF a moment: a CLI keeps appending, and a
 * compaction's own boundary record must not leak into a "before compaction" copy.
 */
export async function* readFileChunks(
  path: string,
  upTo: number,
  chunkBytes = DEFAULT_CHUNK_BYTES,
): AsyncGenerator<Buffer, void, void> {
  const handle = await openAsync(path, 'r');
  try {
    let position = 0;
    while (position < upTo) {
      const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, upTo - position));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break; // the file shrank under us; keep what was read
      position += bytesRead;
      yield bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
    }
  } finally {
    await handle.close();
  }
}

/**
 * `stripTranscript` for a transcript that arrives as byte chunks. Same output
 * as stripping the whole file as one string, but the raw text is never held
 * whole (only parsed records are), and parsing and stripping yield to the event
 * loop between slices instead of freezing it for seconds.
 */
export async function stripTranscriptChunks(
  chunks: AsyncIterable<Buffer>,
  slicer: CooperativeSlicer = new CooperativeSlicer(),
): Promise<string> {
  const decoder = new StringDecoder('utf8');
  const lines: Line[] = [];
  let tail = '';

  const take = async (raw: string): Promise<void> => {
    const line = parseLine(raw);
    if (line) lines.push(line);
    if (slicer.due()) await slicer.yield();
  };

  for await (const chunk of chunks) {
    // Scan only the NEW text for line ends: re-splitting `tail + chunk` would be
    // quadratic on a log with one multi-MB line (a big tool result).
    const text = decoder.write(chunk);
    let start = 0;
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
      const line = tail + text.slice(start, end);
      tail = '';
      start = end + 1;
      // `\r?\n` is the separator: a CR may have ended the previous chunk.
      await take(line.endsWith('\r') ? line.slice(0, -1) : line);
    }
    tail += text.slice(start);
  }
  await take(tail + decoder.end());

  const steps = STRIPPERS[detectFormat(lines)](lines);
  let step = steps.next();
  while (!step.done) {
    if (slicer.due()) await slicer.yield();
    step = steps.next();
  }
  return step.value;
}

/**
 * Strip a session's hook-reported transcript into a Helm temp file.
 * Throws a caller-facing error when the log is unknown or unreadable: the
 * path only arrives through CLI hooks, so an unhooked session cannot do this.
 */
export function writeStrippedTranscript(session: Pick<SessionInfo, 'name' | 'cliTranscriptPath'>): string {
  const source = session.cliTranscriptPath;
  if (!source || !existsSync(source)) {
    logger.warn(`[TranscriptStrip] "${session.name}": no transcript (path=${source ?? 'unset'}, exists=${!!source && existsSync(source)})`);
    throw new Error(
      `No transcript known for "${session.name}". It comes from CLI hooks — install them ` +
        '(docs/cli-hooks.md) and let the session finish one turn, then retry.',
    );
  }
  // Logged in detail: a bad strip only shows up later, as a successor that forgot things.
  const started = Date.now();
  let lines: Line[];
  let bytes: number;
  try {
    bytes = statSync(source).size;
    lines = parse(readLines(source));
  } catch (err) {
    logger.error(`[TranscriptStrip] "${session.name}": reading ${source} failed: ${(err as Error).message}`);
    throw new Error(`Could not read the transcript for "${session.name}": ${(err as Error).message}`);
  }
  const format = detectFormat(lines);
  const md = runSync(STRIPPERS[format](lines));
  const file = writeLargeTextTempFile(md, 'transcript');
  const sections = (role: string) => md.split(`## ${role}\n`).length - 1;
  logger.info(
    `[TranscriptStrip] "${session.name}": ${format} ${source} ` +
      `${bytes} bytes / ${lines.length} records → ${md.length} chars ` +
      `(compactions ${countCompactions(lines)}, user ${sections('User')}, assistant ${sections('Assistant')}, summary ${sections('Earlier summary')}) ` +
      `in ${Date.now() - started}ms → ${file}`,
  );
  if (md.trim().length === 0) {
    logger.warn(`[TranscriptStrip] "${session.name}": strip is EMPTY — unrecognised ${format} log shape? Record types: ` +
      JSON.stringify(countTypes(lines)));
  }
  return file;
}

function countCompactions(lines: Line[]): number {
  return lines.filter(
    l => l.type === 'compacted' || l.type === 'session.compaction_complete' || l.subtype === 'compact_boundary',
  ).length;
}

function countTypes(lines: Line[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const l of lines) {
    const key = String(l.type ?? '?');
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** The first prompt a cleared or freshly spawned session receives. */
export function buildTranscriptResumePrompt(transcriptFile: string, handover?: string, manifestoContext?: string): string {
  const note = handover?.trim();
  const manifesto = manifestoContext?.trim();
  return [
    `Helm moved this conversation into a fresh context. The earlier conversation, stripped of`,
    `tool output and thinking, is at: ${transcriptFile}`,
    'Read that file in full first, then continue the work from where it left off.',
    ...(note ? ['', `Handover note: ${note}`] : []),
    ...(manifesto ? ['', manifesto] : []),
  ].join('\n');
}
