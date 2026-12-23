import { PLAN_SIZES, SETTABLE_PLAN_STATUSES, isPlanSize, type PlanSize, type SettablePlanStatus } from '../../types/plan.js';
import type { ArtifactIntent, ArtifactKind } from '../../types/artifact.js';
import { validateGraphDepth } from '../../session/memory-graph.js';
import {
  MEMORY_KINDS,
  MEMORY_READ_KINDS,
  type MemoryExportFormat,
} from '../../types/memory.js';
import type { NoteInput } from '../../session/memory-kind-policy.js';

export { MEMORY_KINDS, MEMORY_READ_KINDS };

export const MEMORY_SORT_FIELDS = ['created', 'updated', 'accessed'] as const;
export const MEMORY_SORT_ORDERS = ['asc', 'desc'] as const;

/**
 * Parse a value constrained to a fixed set, naming the allowed options in the
 * error so a caller that guessed wrong can correct itself without the schema.
 */
export function asEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new Error(`${field} must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

export function asString(value: unknown, errorMessage: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(errorMessage);
  }
  return value;
}

/**
 * Parse a required boolean ARGUMENT. Distinct from requireBooleanResult, which
 * asserts a truthy *result* and so rejects `false` — using that on an argument
 * makes `false` unsendable, which is how unlocking a session became impossible.
 */
export function asBoolean(value: unknown, errorMessage: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(errorMessage);
  }
  return value;
}

/**
 * Parse a required array-of-strings ARGUMENT. An empty array is valid and
 * meaningful — for an allow-list it is how a grant is revoked — so only the
 * shape is enforced, never the length.
 */
export function asStringArray(value: unknown, errorMessage: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(errorMessage);
  }
  return value as string[];
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}


export function asPlanStatus(value: unknown): SettablePlanStatus {
  if (typeof value === 'string' && SETTABLE_PLAN_STATUSES.includes(value as SettablePlanStatus)) {
    return value as SettablePlanStatus;
  }
  throw new Error(`status must be one of: ${SETTABLE_PLAN_STATUSES.join(', ')}`);
}


export function asPlanTypeOrNull(value: unknown): 'bug' | 'feature' | 'research' | null {
  if (value === null || value === 'bug' || value === 'feature' || value === 'research') {
    return value;
  }
  throw new Error('type must be one of bug, feature, research, or null');
}


export function asPlanSizeOrNull(value: unknown): PlanSize | null {
  if (value === null || isPlanSize(value)) return value;
  throw new Error(`size must be one of ${PLAN_SIZES.join(', ')}, or null`);
}


export function asPlanFilter(value: unknown, fallback: 'all' | 'active' | 'startable' = 'active'): 'all' | 'active' | 'startable' {
  if (value === undefined || value === null) return fallback;
  if (value === 'all' || value === 'active' || value === 'startable') return value;
  throw new Error('filter must be one of all, active, or startable');
}




export function asTerminalReadMode(value: unknown): 'raw' | 'stripped' | 'both' | 'screen' {
  if (value === undefined) return 'stripped';
  if (value === 'raw' || value === 'stripped' || value === 'both' || value === 'screen') return value;
  throw new Error('mode must be one of raw, stripped, both, or screen');
}


export function asArtifactKind(value: unknown): Exclude<ArtifactKind, 'compact'> {
  if (value === 'markdown' || value === 'html') {
    return value;
  }
  throw new Error('kind must be one of markdown or html');
}

export function asArtifactIntent(value: unknown): ArtifactIntent {
  if (value === 'normal' || value === 'manifesto') return value;
  throw new Error('intent must be one of normal or manifesto');
}

/**
 * The kind the SESSION-ADDRESSED artifact surface may mint: 'md', mapped to the
 * internal 'markdown'. v1 is markdown-only on purpose — the phone's create flow
 * is a text box, and HTML from an untrusted phone keyboard is a sanitization
 * question nobody has answered yet (invariant 9). Anything else, including the
 * 'markdown'/'html' spelling the caller-context family uses, is refused loudly
 * rather than coerced, so a client cannot think it asked for something else.
 */
export function asMdArtifactKind(value: unknown): ArtifactKind {
  if (value === 'md') return 'markdown';
  throw new Error("kind must be 'md' — session-addressed artifact creation is markdown-only");
}

export function asStringValue(value: unknown, errorMessage: string): string {
  if (typeof value !== 'string') throw new Error(errorMessage);
  return value;
}

export function asFiniteNumber(value: unknown, errorMessage: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(errorMessage);
  return value;
}

export function asGraphDepth(value: unknown, fallback = 0): number {
  if (value === undefined) return fallback;
  validateGraphDepth(value);
  return value;
}

/**
 * An optional artifact VERSION ARGUMENT. A bare `typeof === 'number'` check is
 * not enough: a fractional or non-finite version (1.5, Infinity, NaN) would
 * pass it and then silently match no version, reading as "the artifact has no
 * content" rather than "you asked a nonsense question". Versions are 1-based
 * integers, full stop.
 */
export function asOptionalArtifactVersion(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error('version must be a positive integer');
  }
  return value;
}

/**
 * An optional byte COUNT argument — a slice offset or length. Rejected the same
 * way a version is: a fractional or non-finite count would reach the file read
 * and produce a short or empty slice, which a caller looping on `eof` reads as
 * a legitimate end of file and saves as a truncated download. Nonsense must
 * fail where it is asked, not where it corrupts.
 */
export function asOptionalByteCount(value: unknown, name: string, min: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer >= ${min}`);
  }
  return value;
}

/**
 * The note fields a caller may set, and nothing else it sent: who wrote or
 * verified a note is Helm's to say. The memory policy judges the values, so
 * one place words every refusal.
 */
export function asNoteInput(args: Record<string, unknown>): NoteInput {
  const fields = ['kind', 'evidence', 'scope', 'revisitWhen', 'files'] as const;
  return Object.fromEntries(fields.filter((field) => args[field] !== undefined).map((field) => [field, args[field]])) as NoteInput;
}

/** Plan ids are stored as UUIDs, so a P-id would quietly match nothing. */
export function asPlanUuid(value: unknown, field: string): string {
  const id = asString(value, `${field} must be a plan UUID`);
  if (/^P-\d+$/i.test(id)) throw new Error(`${field} must be a plan UUID; plan_get_id turns ${id} into one`);
  return id;
}

export function asMemoryExportFormat(value: unknown): MemoryExportFormat {
  if (value === 'markdown' || value === 'json') return value;
  throw new Error('format must be one of markdown or json');
}


export function requireResult<T>(value: T | null, message: string): T {
  if (value === null) {
    throw new Error(message);
  }
  return value;
}


export function requireBooleanResult(value: boolean, message: string): true {
  if (!value) {
    throw new Error(message);
  }
  return true;
}

export function normalizeStructuredContent(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (Array.isArray(value)) {
    return { items: value };
  }
  return { result: value ?? null };
}
