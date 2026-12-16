/**
 * The latest quota reading per account survives a restart, so the display does
 * not go blank until some CLI next happens to report. Only percentages and
 * timestamps under the opaque scope hash are kept, never a name or a path.
 * Same atomic-write style as quota-history-persistence.
 */
import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFileSync, isNumber, isRecord } from './persistence-utils.js';
import type { QuotaProvider, SessionQuotaUsageSnapshot, SessionQuotaWindowSnapshot } from './quota-usage.js';
import { logger } from '../utils/logger.js';

/** A reading without its history (the history has its own file) plus who it belongs to. */
export interface StoredQuotaReading extends Omit<SessionQuotaUsageSnapshot, 'history'> {
  provider?: QuotaProvider;
}

export interface QuotaSnapshotStore {
  load(): Map<string, StoredQuotaReading>;
  /** false when the write failed, so the caller knows the file is still behind. */
  save(entries: ReadonlyMap<string, StoredQuotaReading>): boolean;
}

function parseWindow(value: unknown): SessionQuotaWindowSnapshot | undefined {
  if (!isRecord(value) || !isNumber(value.usedPercent) || !isNumber(value.resetsAtEpochMs)) return undefined;
  if (value.usedPercent < 0 || value.usedPercent > 100 || value.resetsAtEpochMs <= 0) return undefined;
  return { usedPercent: value.usedPercent, resetsAtEpochMs: value.resetsAtEpochMs };
}

function parseReading(value: unknown): StoredQuotaReading | undefined {
  if (!isRecord(value) || !isNumber(value.measuredAtEpochMs) || value.measuredAtEpochMs <= 0) return undefined;
  // fiveHour may be absent (weekly-only plan); present but malformed rejects the reading.
  const fiveHour = value.fiveHour === undefined ? undefined : parseWindow(value.fiveHour);
  const weekly = parseWindow(value.weekly);
  if ((value.fiveHour !== undefined && !fiveHour) || !weekly) return undefined;
  const provider = value.provider === 'claude' || value.provider === 'codex' ? value.provider : undefined;
  return { ...(fiveHour ? { fiveHour } : {}), weekly, measuredAtEpochMs: value.measuredAtEpochMs, ...(provider ? { provider } : {}) };
}

export function createQuotaSnapshotStore(filePath: string): QuotaSnapshotStore {
  return {
    load() {
      const result = new Map<string, StoredQuotaReading>();
      if (!existsSync(filePath)) return result;
      try {
        const raw: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
        if (!isRecord(raw)) return result;
        for (const [scope, value] of Object.entries(raw)) {
          const reading = parseReading(value);
          if (reading) result.set(scope, reading);
        }
      } catch (error) {
        logger.warn(`[QuotaSnapshots] Ignoring unreadable ${filePath}: ${String(error)}`);
      }
      return result;
    },
    save(entries) {
      try {
        atomicWriteFileSync(filePath, JSON.stringify(Object.fromEntries(entries)));
        return true;
      } catch (error) {
        logger.warn(`[QuotaSnapshots] Could not save ${filePath}: ${String(error)}`);
        return false;
      }
    },
  };
}
