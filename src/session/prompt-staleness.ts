/**
 * A CLI type has ONE prompt-cache timer (`cacheExpireMinutes`): the minutes
 * after the last prompt at which its cache counts as expired. Absent = the
 * 60-minute default, N >= 1 = custom, 0 = Off (no cache: never stale).
 *
 * Everything cache-shaped keys on it: the row fade drains over it, keep-warm
 * pings just before it, and past it the session is stale and AutoFreezer
 * freezes it. There is no earlier warning stage.
 */
export const DEFAULT_CACHE_EXPIRE_MINUTES = 60;

export type PromptStaleness = 'fresh' | 'expired';

export interface StalenessThresholds {
  cacheExpireMinutes?: number;
}

/** The cache timer in minutes: the default when absent, 0 when Off. */
export function cacheTimerMinutes(t: StalenessThresholds | null | undefined): number {
  const minutes = t?.cacheExpireMinutes ?? DEFAULT_CACHE_EXPIRE_MINUTES;
  return minutes > 0 ? minutes : 0;
}

/** The cache timer in ms; Infinity when Off (0), so nothing ever lapses. */
export function expireAfterMs(t: StalenessThresholds | null | undefined): number {
  const minutes = cacheTimerMinutes(t);
  return minutes > 0 ? minutes * 60_000 : Infinity;
}

/**
 * The cache-timer restart for a prompt Helm saw submitted (Enter typed, a
 * delivery). A hooked session gets none: its hooks report the real submit,
 * and a guess here would hide a prompt that never reached the CLI.
 */
export function promptTimerStamp(session: { hooked?: boolean }, at: number): { lastPromptAt?: number } {
  return session.hooked ? {} : { lastPromptAt: at };
}

/** A session never prompted, or with the cache timer Off, has nothing cached to lose: it is fresh. */
export function promptStaleness(lastPromptAt: number | undefined, now: number, t: StalenessThresholds | null | undefined): PromptStaleness {
  if (lastPromptAt === undefined) return 'fresh';
  return now - lastPromptAt > expireAfterMs(t) ? 'expired' : 'fresh';
}
