/**
 * The Account card (Tools → Basics): one account's latest 5h / weekly reading and the
 * factory cap verdict, as text. The verdict itself comes from main (session/quota-cap.ts),
 * the same rule factory_spawn acts on.
 */
import type { QuotaUsageReading, QuotaWindowReading } from '../../../../src/session/quota-usage.js';
import { QUOTA_FIVE_HOUR_CAP_PERCENT, QUOTA_SPAWN_CAP_PERCENT, QUOTA_UNKNOWN_MAX_WORKERS, type QuotaCapVerdict } from '../../../../src/session/quota-cap.js';
import { formatQuotaResetIn, formatSpan } from '../../../session-context-usage.js';

export type QuotaBarTone = 'ok' | 'warn' | 'danger';
export const quotaBarTone = (percent: number): QuotaBarTone => percent >= 90 ? 'danger' : percent >= 75 ? 'warn' : 'ok';

export interface AccountWindowView { label: '5h' | 'Week'; percent: number | null; tone: QuotaBarTone; resets: string }
export interface AccountCardView {
  windows: AccountWindowView[];
  freshness: { badge: 'fresh' | 'stale' | 'none'; text: string };
  cap: { label: string; detail: string };
}

/** The thresholds line under the cap: read-only (constants in main). */
export const QUOTA_CAP_RULES = `pause spawns: weekly ≥ ${QUOTA_SPAWN_CAP_PERCENT}% or 5h ≥ ${QUOTA_FIVE_HOUR_CAP_PERCENT}% · no or stale reading: ${QUOTA_UNKNOWN_MAX_WORKERS} worker per account`;

function windowView(label: AccountWindowView['label'], window: QuotaWindowReading, now: number): AccountWindowView {
  const percent = window.usedPercent === null ? null : Math.round(window.usedPercent);
  return { label, percent, tone: percent === null ? 'ok' : quotaBarTone(percent), resets: formatQuotaResetIn(window.resetsAtEpochMs, now) ?? 'window has reset' };
}

function capView(cap: QuotaCapVerdict): AccountCardView['cap'] {
  const limited = `Limited: ${QUOTA_UNKNOWN_MAX_WORKERS} worker at a time`;
  switch (cap.state) {
    case 'allowed':
      return { label: 'Spawning allowed', detail: `Weekly ${Math.round(cap.weekly)}% is under ${QUOTA_SPAWN_CAP_PERCENT}%, 5h ${Math.round(cap.fiveHour)}% under ${QUOTA_FIVE_HOUR_CAP_PERCENT}%.` };
    case 'paused':
      return { label: 'Spawning paused', detail: `${cap.window === 'weekly' ? 'Weekly' : '5h'} ${Math.round(cap.usedPercent)}% is at or over the ${cap.capPercent}% cap: no new factory work on this account until it resets.` };
    case 'limited':
      return { label: limited, detail: cap.reason === 'stale'
        ? 'A stale reading cannot prove there is headroom, so the account allows one concurrent worker.'
        : 'No reading yet, so the account allows one concurrent worker.' };
  }
}

export function accountCardView(reading: QuotaUsageReading | null, cap: QuotaCapVerdict, now = Date.now()): AccountCardView {
  if (!reading) return { windows: [], freshness: { badge: 'none', text: 'no reading yet: it arrives from a running session' }, cap: capView(cap) };
  const age = `measured ${formatSpan(now - reading.measuredAt)} ago`;
  return {
    // A weekly-only plan has no 5h window to show.
    windows: [...(reading.fiveHour ? [windowView('5h', reading.fiveHour, now)] : []), windowView('Week', reading.weekly, now)],
    freshness: reading.fresh
      ? { badge: 'fresh', text: age }
      : { badge: 'stale', text: reading.valid ? `${age}; the windows are still open, so the numbers are kept` : `${age}; a window has reset since` },
    cap: capView(cap),
  };
}
