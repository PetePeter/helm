/**
 * The factory's quota cap, per ACCOUNT (docs/software-factory.md). One rule read by
 * two places: factory_spawn refuses on it, and the Tools page Account card shows it.
 */
import type { QuotaProvider, QuotaUsageReading } from './quota-usage.js';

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
  | { state: 'paused'; window: 'weekly' | 'fiveHour'; usedPercent: number; capPercent: number; resetsAtEpochMs: number }
  /** No current reading (stale, a window reset, or never reported): QUOTA_UNKNOWN_MAX_WORKERS workers at a time. */
  | { state: 'limited'; reason: 'stale' | 'missing' };

export function quotaCapVerdict(reading: QuotaUsageReading | null): QuotaCapVerdict {
  if (!reading) return { state: 'limited', reason: 'missing' };
  if (!reading.fresh || !reading.valid) return { state: 'limited', reason: 'stale' };
  const weekly = reading.weekly.usedPercent ?? 0;
  const fiveHour = reading.fiveHour?.usedPercent ?? 0;
  if (weekly >= QUOTA_SPAWN_CAP_PERCENT) return { state: 'paused', window: 'weekly', usedPercent: weekly, capPercent: QUOTA_SPAWN_CAP_PERCENT, resetsAtEpochMs: reading.weekly.resetsAtEpochMs };
  if (fiveHour >= QUOTA_FIVE_HOUR_CAP_PERCENT) return { state: 'paused', window: 'fiveHour', usedPercent: fiveHour, capPercent: QUOTA_FIVE_HOUR_CAP_PERCENT, resetsAtEpochMs: reading.fiveHour!.resetsAtEpochMs };
  return { state: 'allowed', weekly, fiveHour };
}

/**
 * The factory floor's cap pill (FactoryNode.cap), from the same verdict factory_spawn obeys:
 * `ok`, `winding` (an account is at a cap: no new spawns, running workers finish) or
 * `stale` (no current reading: QUOTA_UNKNOWN_MAX_WORKERS worker at a time). Separate from the user's Pause.
 */
export const FACTORY_CAP_STATES = ['ok', 'stale', 'winding'] as const;
export type FactoryCapState = typeof FACTORY_CAP_STATES[number];

export interface FactoryCap {
  state: FactoryCapState;
  /** One line for the banner; absent when ok. */
  reason?: string;
  /** When the capped window resets (winding only). */
  resumesAt?: number;
  /** The account's provider, when the cap is not ok. */
  provider?: QuotaProvider;
}

export const FACTORY_CAP_OK: FactoryCap = { state: 'ok' };

export function factoryCapOf(verdict: QuotaCapVerdict, provider?: QuotaProvider): FactoryCap {
  const who = provider ? `${provider === 'claude' ? 'Claude' : 'Codex'} ` : '';
  const account = provider ? { provider } : {};
  switch (verdict.state) {
    case 'allowed':
      return FACTORY_CAP_OK;
    case 'paused':
      return {
        state: 'winding',
        reason: `${who}${verdict.window === 'weekly' ? 'weekly' : '5h'} quota ${Math.round(verdict.usedPercent)}% used (cap ${verdict.capPercent}%): no new spawns, running workers finish`,
        resumesAt: verdict.resetsAtEpochMs,
        ...account,
      };
    case 'limited':
      return {
        state: 'stale',
        reason: `${who}quota reading ${verdict.reason === 'stale' ? 'is stale' : 'is missing'}: ${QUOTA_UNKNOWN_MAX_WORKERS} worker at a time`,
        ...account,
      };
  }
}

/** The floor shows one pill: the most restrictive account's cap (winding over stale over ok; the earliest-listed wins a tie). */
export function worstFactoryCap(caps: readonly FactoryCap[]): FactoryCap {
  return caps.reduce((worst, cap) => FACTORY_CAP_STATES.indexOf(cap.state) > FACTORY_CAP_STATES.indexOf(worst.state) ? cap : worst, FACTORY_CAP_OK);
}
