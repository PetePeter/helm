/**
 * TimeTracker — how long the user worked on each project, in 5-minute slots.
 *
 * A slot is "user" time for exactly one project: the one that got the most
 * user input in it (ties go to the latest). AI activity is tracked as a
 * separate "ai" kind, one per session per slot, so N agents running in
 * parallel earn N times the minutes. Token use is summed per project, CLI, and directory per slot;
 * keydowns are counted per project without the user-time noise floor.
 * Each context reading adds its rise; a drop (compact,
 * /clear, quick compact) adds the new, smaller context. Open slots live in
 * memory and are appended to JSONL once they end (or on flush at shutdown).
 * See docs/time-tracking.md.
 */

import type { TimePersistence } from './time-persistence.js';
import type { ChartModel } from './chart-model.js';

export const SLOT_MS = 5 * 60_000;
/**
 * Noise floor: a project needs this much input in a slot to earn it. One
 * keystroke weighs 1; a submit (Enter, a phone message, a phone
 * edit) weighs the whole floor, so a single deliberate send always counts
 * and a few stray keys never do.
 */
export const SUBMIT_WEIGHT = 20;
/**
 * An open turn with no sign of work for this long stops earning AI time. A missed
 * turn end (Esc interrupt, StopFailure, crash) sends no Stop; without this cap the
 * session would count AI time forever. Long enough to cover a quiet tool call.
 */
export const AI_SILENCE_MS = 15 * 60_000;
const SLOT_MINUTES = SLOT_MS / 60_000;
/** Slots persisted before `minutes` was recorded were 5 minutes long. */
const LEGACY_SLOT_MINUTES = 5;

export type SlotKind = 'user' | 'ai' | 'tokens' | 'keys';
export type TokenUsageSource = 'transcript' | 'api' | 'statusline' | 'unknown';

export interface TimeSlot {
  start: number;
  kind: SlotKind;
  projectKey: string;
  projectName: string;
  dir: string;
  /** Kinds 'user' and 'ai': the slot's length; absent on legacy 5-minute slots. */
  minutes?: number;
  /** Kind 'ai' only: the session that earned it; absent on slots that counted once per project. */
  sessionId?: string;
  /** Kind 'tokens' only. */
  tokens?: number;
  /** Kind 'tokens' only; absent on slots written before it was recorded. */
  cliType?: string;
  /** Kind 'keys' only: physical desktop keydown events. */
  keys?: number;
}

/** Where a session's time is credited. projectKey is the Helm project id, else the dir. */
export interface SessionWhere {
  projectKey: string;
  projectName: string;
  dir: string;
  /** The session's CLI type; only token slots keep it. */
  cliType?: string;
}

interface UserTally { name: string; count: number; last: number; dirs: Map<string, number> }
interface OpenSlot { user: Map<string, UserTally>; ai: Map<string, TimeSlot>; tokens: Map<string, TimeSlot>; keys: Map<string, TimeSlot> }

export interface TimeTrackerDeps {
  persistence: Pick<TimePersistence, 'append' | 'load' | 'saveBaselines' | 'loadBaselines'>;
  resolve: (sessionId: string) => SessionWhere | null;
  now?: () => number;
}

export class TimeTracker {
  private readonly open = new Map<number, OpenSlot>();
  /** Sessions whose current turn is user-originated or has proven agent work. */
  private readonly aiArmed = new Set<string>();
  /** Last sign of agent work per session: arming, hook work, token growth, or hookless PTY output. */
  private readonly lastAiActivity = new Map<string, number>();
  /** Last context reading per stream, saved with the ledger so a restart loses no growth. */
  private readonly lastTokens: Map<string, number>;
  /** False on a first run: streams already counted by an earlier version are unknown, so readings only prime. */
  readonly hasSavedBaselines: boolean;
  private readonly now: () => number;
  private seq = 0;

  constructor(private readonly deps: TimeTrackerDeps) {
    this.now = deps.now ?? Date.now;
    const saved = deps.persistence.loadBaselines();
    this.hasSavedBaselines = saved !== null;
    this.lastTokens = saved ?? new Map();
  }

  recordUser(weight: number, sessionId: string): boolean {
    const where = this.deps.resolve(sessionId);
    if (!where) return false;
    this.recordUserAt(weight, where);
    return true;
  }

  /** Credit and arm only prompts sent on the user's behalf. System pings need real hook work. */
  recordPrompt(sessionId: string, origin: 'user' | 'system'): void {
    if (origin !== 'user' || !this.recordUser(SUBMIT_WEIGHT, sessionId)) return;
    this.armAi(sessionId);
  }

  /** Terminal keystrokes count as user time; only an accepted Enter starts an AI turn. */
  recordTerminalInput(sessionId: string, data: string): void {
    const submitted = data.includes('\r');
    if (!this.recordUser(submitted ? SUBMIT_WEIGHT : 1, sessionId) || !submitted) return;
    this.armAi(sessionId);
  }

  /** Keydown events are counted separately from PTY bytes and pasted text. */
  recordKeys(sessionId: string, count: number, at = this.now()): void {
    const where = this.deps.resolve(sessionId);
    if (where) this.recordKeysAt(where, count, at);
  }

  /** Credit a project view whose keyboard input is not bound to a session. */
  recordKeysAt(where: SessionWhere, count: number, at = this.now()): void {
    if (!Number.isSafeInteger(count) || count <= 0 || !Number.isFinite(at)) return;
    // A renderer timestamp must never close the main process's current user slot early.
    const safeAt = Math.min(at, this.now());
    const start = slotStart(safeAt);
    const keys = this.slotFor(safeAt).keys;
    const slot = keys.get(where.projectKey) ?? { start, kind: 'keys' as const, projectKey: where.projectKey, projectName: where.projectName, dir: where.dir, keys: 0 };
    slot.keys! += count;
    keys.set(where.projectKey, slot);
  }

  /** User input that happened outside a session's terminal (planner, artifacts). */
  recordUserAt(weight: number, where: SessionWhere): void {
    const tally = this.slotFor().user;
    const entry = tally.get(where.projectKey) ?? { name: where.projectName, count: 0, last: 0, dirs: new Map() };
    entry.count += weight;
    entry.last = ++this.seq;
    entry.dirs.set(where.dir, (entry.dirs.get(where.dir) ?? 0) + weight);
    tally.set(where.projectKey, entry);
  }

  recordAi(sessionId: string): void {
    const where = this.deps.resolve(sessionId);
    if (!where) return;
    const start = slotStart(this.now());
    const ai = this.slotFor().ai;
    if (!ai.has(sessionId)) ai.set(sessionId, { start, kind: 'ai', projectKey: where.projectKey, projectName: where.projectName, dir: where.dir, minutes: SLOT_MINUTES, sessionId });
  }

  /**
   * A context snapshot: a rise adds growth, a drop adds the smaller post-reset context.
   * Sources have different measurement semantics, so switching source primes a new baseline.
   */
  recordTokens(sessionId: string, tokens: number, source: TokenUsageSource = 'unknown'): void {
    const prefix = `${sessionId}#context-source:`;
    const stream = `${prefix}${source}`;
    // Legacy baselines were untyped. They cannot safely be compared with a source-aware snapshot.
    for (const knownStream of this.lastTokens.keys()) {
      if ((knownStream === sessionId || knownStream.startsWith(prefix)) && knownStream !== stream) {
        this.lastTokens.delete(knownStream);
      }
    }
    this.addTokens(sessionId, stream, tokens, undefined);
  }

  /**
   * A sub-agent's context reading. Its whole context is new work, so the
   * baseline is zero; each sub-agent is a stream of its own beside the main one.
   */
  recordSubagentTokens(sessionId: string, agentKey: string, tokens: number): void {
    this.addTokens(sessionId, `${sessionId}#${agentKey}`, tokens, 0);
  }

  /** A sub-agent already counted before Helm started: only its later growth is new. */
  primeSubagentTokens(sessionId: string, agentKey: string, tokens: number): void {
    this.lastTokens.set(`${sessionId}#${agentKey}`, tokens);
  }

  private addTokens(sessionId: string, stream: string, tokens: number, baseline: number | undefined): void {
    // A reading that cannot be placed leaves the baseline alone, so its growth counts once it can.
    const where = this.deps.resolve(sessionId);
    if (!where) return;
    const prev = this.lastTokens.get(stream) ?? baseline;
    this.lastTokens.set(stream, tokens);
    if (prev === undefined) return;
    const added = tokens >= prev ? tokens - prev : tokens;
    if (!added) return;
    this.noteAiActivity(sessionId);
    const start = slotStart(this.now());
    const map = this.slotFor().tokens;
    const key = tokenKey(where.projectKey, where.cliType, where.dir);
    const slot = map.get(key) ?? { start, kind: 'tokens' as const, ...where, tokens: 0 };
    slot.tokens! += added;
    map.set(key, slot);
  }

  /** A removed session's streams: its id is never reused, but its baselines would live in the file forever. */
  forgetSession(sessionId: string): void {
    for (const stream of this.lastTokens.keys()) {
      if (stream === sessionId || stream.startsWith(`${sessionId}#`)) this.lastTokens.delete(stream);
    }
    this.aiArmed.delete(sessionId);
    this.lastAiActivity.delete(sessionId);
  }

  /** A user prompt or real agent work started a turn. */
  armAi(sessionId: string): void {
    this.aiArmed.add(sessionId);
    this.noteAiActivity(sessionId);
  }

  /** Evidence the agent is still working; credits the slot while a turn is open. */
  noteAiActivity(sessionId: string): void {
    if (!this.aiArmed.has(sessionId)) return;
    this.lastAiActivity.set(sessionId, this.now());
    this.recordAi(sessionId);
  }

  /** A Stop hook or fallback idle ended the turn. */
  disarmAi(sessionId: string): void {
    this.aiArmed.delete(sessionId);
    this.lastAiActivity.delete(sessionId);
  }

  /** Credit open turns and persist slots that have ended. Call at least once per slot. */
  tick(): void {
    for (const id of this.aiArmed) {
      // A closed session never reports a turn end; drop it once it cannot be placed.
      if (!this.deps.resolve(id)) this.forgetSession(id);
      // A turn whose end was never reported goes silent: stop crediting it.
      else if (this.now() - (this.lastAiActivity.get(id) ?? 0) > AI_SILENCE_MS) this.disarmAi(id);
      else this.recordAi(id);
    }
    this.closeBefore(slotStart(this.now()));
    this.deps.persistence.saveBaselines(this.lastTokens);
  }

  /** Persist every open slot, ended or not. Call at shutdown. */
  flush(): void {
    this.closeBefore(Infinity);
    this.deps.persistence.saveBaselines(this.lastTokens);
  }

  /** Slots starting in [from, to), persisted plus still open. */
  query(from: number, to: number): TimeSlot[] {
    const all = [...this.deps.persistence.load(from, to)];
    for (const [start, slot] of this.open) {
      if (start >= from && start < to) all.push(...resolveSlot(start, slot));
    }
    // A slot flushed at shutdown and reopened after restart is written twice:
    // time is presence, so the latest wins; tokens are disjoint partials, so they sum.
    const unique = new Map<string, TimeSlot>();
    for (const s of all) {
      const key = s.kind === 'user' ? `u${s.start}` : `${s.kind}${s.start}|${s.kind === 'tokens' ? tokenKey(s.projectKey, s.cliType, s.dir) : s.kind === 'ai' ? s.sessionId ?? s.projectKey : s.projectKey}`;
      const seen = unique.get(key);
      unique.set(key, s.kind === 'tokens' && seen ? { ...s, tokens: (seen.tokens ?? 0) + (s.tokens ?? 0) }
        : s.kind === 'keys' && seen ? { ...s, keys: (seen.keys ?? 0) + (s.keys ?? 0) } : s);
    }
    return [...unique.values()].sort((a, b) => a.start - b.start);
  }

  private slotFor(at = this.now()): OpenSlot {
    const start = slotStart(at);
    this.closeBefore(start);
    let slot = this.open.get(start);
    if (!slot) {
      slot = { user: new Map(), ai: new Map(), tokens: new Map(), keys: new Map() };
      this.open.set(start, slot);
    }
    return slot;
  }

  private closeBefore(limit: number): void {
    const closed: TimeSlot[] = [];
    for (const [start, slot] of this.open) {
      if (start >= limit) continue;
      closed.push(...resolveSlot(start, slot));
      this.open.delete(start);
    }
    if (closed.length) this.deps.persistence.append(closed);
  }
}

function tokenKey(projectKey: string, cliType: string | undefined, dir: string): string {
  return `${projectKey}|${cliType ?? ''}|${dir}`;
}

function slotMinutes(slot: TimeSlot): number {
  return slot.minutes ?? LEGACY_SLOT_MINUTES;
}

function slotStart(ms: number): number {
  return ms - (ms % SLOT_MS);
}

function maxKey<T>(map: Map<string, T>, score: (v: T) => [number, number]): string | null {
  let best: string | null = null;
  let bestScore: [number, number] = [0, -1];
  for (const [key, v] of map) {
    const s = score(v);
    if (s[0] > bestScore[0] || (s[0] === bestScore[0] && s[1] > bestScore[1])) { best = key; bestScore = s; }
  }
  return best;
}

function resolveSlot(start: number, slot: OpenSlot): TimeSlot[] {
  const result: TimeSlot[] = [...slot.ai.values(), ...slot.tokens.values(), ...slot.keys.values()];
  const projectKey = maxKey(slot.user, t => [t.count >= SUBMIT_WEIGHT ? t.count : -1, t.last]);
  if (projectKey) {
    const tally = slot.user.get(projectKey)!;
    const dir = maxKey(tally.dirs, n => [n, 0])!;
    result.push({ start, kind: 'user', projectKey, projectName: tally.name, dir, minutes: SLOT_MINUTES });
  }
  return result;
}

// ── Timesheet ────────────────────────────────────────────────────────

export type TimesheetPeriod = 'hour' | 'day' | 'week' | 'month';

export interface TimesheetRow { dir: string; user: number[]; ai: number[]; tokens: number[] }

export interface Timesheet {
  /** Start of each column (local time, ms). */
  columns: number[];
  rows: TimesheetRow[];
  totals: { user: number[]; ai: number[]; tokens: number[] };
}

/**
 * Column edges (n+1 values) for a view around `anchor`, on local calendar
 * boundaries: 'hour' = the 24 hours of its day, 'day' = the 7 days of its Tuesday week, 'week' = the Tuesday
 * weeks covering its month, 'month' = the 12 months of its year.
 */
export function periodEdges(period: TimesheetPeriod, anchor: number): number[] {
  const d = new Date(anchor);
  d.setHours(0, 0, 0, 0);
  if (period === 'hour') {
    return Array.from({ length: 25 }, (_, i) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), i).getTime());
  }
  if (period === 'month') {
    return Array.from({ length: 13 }, (_, i) => new Date(d.getFullYear(), i, 1).getTime());
  }
  if (period === 'day') {
    const weekStart = tuesdayOf(d);
    return Array.from({ length: 8 }, (_, i) => new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + i).getTime());
  }
  const monthEnd = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
  const cursor = tuesdayOf(new Date(d.getFullYear(), d.getMonth(), 1));
  const edges = [cursor.getTime()];
  while (edges[edges.length - 1] < monthEnd) {
    cursor.setDate(cursor.getDate() + 7);
    edges.push(cursor.getTime());
  }
  return edges;
}

function tuesdayOf(d: Date): Date {
  const offset = (d.getDay() + 5) % 7;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - offset);
}

/**
 * Minutes and tokens per directory and column for one project (null = every
 * project). Rows sorted by dir.
 */
export function buildTimesheet(slots: TimeSlot[], projectKey: string | null, edges: number[]): Timesheet {
  const n = edges.length - 1;
  const zeros = () => new Array<number>(n).fill(0);
  const rows = new Map<string, TimesheetRow>();
  const totals = { user: zeros(), ai: zeros(), tokens: zeros() };
  for (const slot of slots) {
    if (slot.kind === 'keys') continue;
    if (projectKey !== null && slot.projectKey !== projectKey) continue;
    const col = columnOf(edges, slot.start);
    if (col < 0) continue;
    let row = rows.get(slot.dir);
    if (!row) { row = { dir: slot.dir, user: zeros(), ai: zeros(), tokens: zeros() }; rows.set(slot.dir, row); }
    if (slot.kind === 'tokens') {
      row.tokens[col] += slot.tokens ?? 0;
      totals.tokens[col] += slot.tokens ?? 0;
      continue;
    }
    const minutes = slotMinutes(slot);
    row[slot.kind][col] += minutes;
    totals[slot.kind][col] += minutes;
  }
  return {
    columns: edges.slice(0, n),
    rows: [...rows.values()].sort((a, b) => a.dir.localeCompare(b.dir)),
    totals,
  };
}

/** Tokens per CLI per column. */
export interface TokenSheet {
  columns: number[];
  rows: { cliType: string; label: string; tokens: number[] }[];
  totals: number[];
}

export const OTHER_CLI = 'other';

/**
 * Tokens per configured CLI per column, in config order and zero-filled;
 * untagged or no-longer-configured CLIs share one trailing "other" row.
 */
export function buildTokenSheet(slots: TimeSlot[], edges: number[], cliTypes: string[], labelOf: (cliType: string) => string = id => id): TokenSheet {
  const n = edges.length - 1;
  const rows = new Map(cliTypes.map(cliType => [cliType, new Array<number>(n).fill(0)]));
  const totals = new Array<number>(n).fill(0);
  for (const slot of slots) {
    if (slot.kind !== 'tokens' || !slot.tokens) continue;
    const col = columnOf(edges, slot.start);
    if (col < 0) continue;
    const cliType = slot.cliType && rows.has(slot.cliType) ? slot.cliType : OTHER_CLI;
    let row = rows.get(cliType);
    if (!row) { row = new Array<number>(n).fill(0); rows.set(cliType, row); }
    row[col] += slot.tokens;
    totals[col] += slot.tokens;
  }
  const other = rows.get(OTHER_CLI);
  rows.delete(OTHER_CLI);
  if (other) rows.set(OTHER_CLI, other);
  return { columns: edges.slice(0, n), rows: [...rows].map(([cliType, tokens]) => ({ cliType, label: cliType === OTHER_CLI ? OTHER_CLI : labelOf(cliType), tokens })), totals };
}

/** Keydown counts per project and calendar column, independent of CLI. */
export interface KeySheet {
  columns: number[];
  rows: { projectKey: string; projectName: string; keys: number[] }[];
  totals: number[];
}

export function buildKeySheet(slots: TimeSlot[], edges: number[]): KeySheet {
  const n = edges.length - 1;
  const rows = new Map<string, KeySheet['rows'][number]>();
  const totals = new Array<number>(n).fill(0);
  for (const slot of slots) {
    if (slot.kind !== 'keys' || !slot.keys) continue;
    const col = columnOf(edges, slot.start);
    if (col < 0) continue;
    let row = rows.get(slot.projectKey);
    if (!row) {
      row = { projectKey: slot.projectKey, projectName: slot.projectName, keys: new Array<number>(n).fill(0) };
      rows.set(slot.projectKey, row);
    }
    row.keys[col] += slot.keys;
    totals[col] += slot.keys;
  }
  return {
    columns: edges.slice(0, n),
    rows: [...rows.values()].sort((a, b) =>
      b.keys.reduce((sum, count) => sum + count, 0) - a.keys.reduce((sum, count) => sum + count, 0)
      || a.projectName.localeCompare(b.projectName)),
    totals,
  };
}

export interface ProjectTotal { projectKey: string; projectName: string; user: number; ai: number; tokens: number }

/** A Time view (desktop pane, phone tab) with its transport-neutral chart data. */
export type TimesheetQueryResult =
  | { sheet: Timesheet; chartModel: ChartModel }
  | { projects: ProjectTotal[]; sheet: Timesheet; chartModel: ChartModel };

export interface TokenQueryResult { sheet: TokenSheet; chartModel: ChartModel }
export interface KeyQueryResult { sheet: KeySheet }

/** Minutes and tokens per project across the given slots, most user time first. */
export function summarizeProjects(slots: TimeSlot[]): ProjectTotal[] {
  const totals = new Map<string, ProjectTotal>();
  for (const slot of slots) {
    if (slot.kind === 'keys') continue;
    let total = totals.get(slot.projectKey);
    if (!total) { total = { projectKey: slot.projectKey, projectName: slot.projectName, user: 0, ai: 0, tokens: 0 }; totals.set(slot.projectKey, total); }
    if (slot.kind === 'tokens') total.tokens += slot.tokens ?? 0;
    else total[slot.kind] += slotMinutes(slot);
  }
  return [...totals.values()].sort((a, b) => b.user - a.user || b.ai - a.ai || a.projectName.localeCompare(b.projectName));
}

function columnOf(edges: number[], t: number): number {
  for (let i = 0; i < edges.length - 1; i++) if (t >= edges[i] && t < edges[i + 1]) return i;
  return -1;
}

export function timesheetToCsv(sheet: Pick<Timesheet, 'columns' | 'rows'>, projectName: string): string {
  const lines = ['period_start,project,directory,you_minutes,ai_minutes,tokens'];
  for (const row of sheet.rows) {
    sheet.columns.forEach((col, i) => {
      if (!row.user[i] && !row.ai[i] && !row.tokens[i]) return;
      lines.push([localDate(col), csvField(projectName), csvField(row.dir), row.user[i], row.ai[i], row.tokens[i]].join(','));
    });
  }
  return lines.join('\n') + '\n';
}

function localDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return d.getHours() ? `${date} ${pad(d.getHours())}:00` : date;
}

function csvField(v: string): string {
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}
