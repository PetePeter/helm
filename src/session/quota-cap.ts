/**
 * The factory's quota cap, per ACCOUNT (docs/software-factory.md). One rule read by
 * two places: factory_spawn refuses on it, and the Tools page Account card shows it.
 */
import type { QuotaUsageReading } from './quota-usage.js';

/** Refuse to start more work on an account whose weekly quota is this used... */
export const QUOTA_SPAWN_CAP_PERCENT = 85;
/** ...or whose five-hour quota is this used. */
export const QUOTA_FIVE_HOUR_CAP_PERCENT = 90;
/** Workers allowed at once on an account whose quota reading is stale, invalid or missing: the cap cannot be checked, so it is not lifted. */
export const QUOTA_UNKNOWN_MAX_WORKERS = 1;

export type QuotaCapVerdict =
  /** A current reading under both caps. */
  | { state: 'allowed'; weekly: number; fiveHour: number }
  /** A current reading at or over a cap: no new work on the account. */
  | { state: 'paused'; window: 'weekly' | 'fiveHour'; usedPercent: number; capPercent: number }
  /** No current reading (stale, a window reset, or never reported): QUOTA_UNKNOWN_MAX_WORKERS workers at a time. */
  | { state: 'limited'; reason: 'stale' | 'missing' };

export function quotaCapVerdict(reading: QuotaUsageReading | null): QuotaCapVerdict {
  if (!reading) return { state: 'limited', reason: 'missing' };
  if (!reading.fresh || !reading.valid) return { state: 'limited', reason: 'stale' };
  const weekly = reading.weekly.usedPercent ?? 0;
  const fiveHour = reading.fiveHour.usedPercent ?? 0;
  if (weekly >= QUOTA_SPAWN_CAP_PERCENT) return { state: 'paused', window: 'weekly', usedPercent: weekly, capPercent: QUOTA_SPAWN_CAP_PERCENT };
  if (fiveHour >= QUOTA_FIVE_HOUR_CAP_PERCENT) return { state: 'paused', window: 'fiveHour', usedPercent: fiveHour, capPercent: QUOTA_FIVE_HOUR_CAP_PERCENT };
  return { state: 'allowed', weekly, fiveHour };
}
