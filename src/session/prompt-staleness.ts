/**
 * How stale a session is since its last prompt: one tier. Past the CLI's long
 * cache (`cacheExpireMinutes`) the cache has gone and AutoFreezer freezes the
 * session. There is deliberately no earlier warning stage.
 *
 * The CLI's short cache (`cacheWarnMinutes` — the key's legacy spelling) is no
 * longer a stage; it is the window keep-warm protects and the row fade drains
 * over. Mess reminders do not read either: they key on the session stopping
 * (mess-notifier.ts).
 */
export const DEFAULT_CACHE_WARN_MINUTES = 5;
export const DEFAULT_CACHE_EXPIRE_MINUTES = 60;

export type PromptStaleness = 'fresh' | 'expired';

export interface StalenessThresholds {
  cacheWarnMinutes?: number;
  cacheExpireMinutes?: number;
  /** A local model has no prompt cache to lose: the session never goes stale. */
  noPromptCache?: boolean;
}

/** The CLI's short cache window: what keep-warm pings before and the row fade drains over. */
export function shortCacheMs(t: StalenessThresholds | null | undefined): number {
  return (t?.cacheWarnMinutes || DEFAULT_CACHE_WARN_MINUTES) * 60_000;
}

export function expireAfterMs(t: StalenessThresholds | null | undefined): number {
  return (t?.cacheExpireMinutes || DEFAULT_CACHE_EXPIRE_MINUTES) * 60_000;
}

/**
 * The cache-timer restart for a prompt Helm saw submitted (Enter typed, a
 * delivery). A hooked session gets none: its hooks report the real submit,
 * and a guess here would hide a prompt that never reached the CLI.
 */
export function promptTimerStamp(session: { hooked?: boolean }, at: number): { lastPromptAt?: number } {
  return session.hooked ? {} : { lastPromptAt: at };
}

/** A session never prompted, or on a CLI with no prompt cache, has nothing cached to lose: it is fresh. */
export function promptStaleness(lastPromptAt: number | undefined, now: number, t: StalenessThresholds | null | undefined): PromptStaleness {
  if (lastPromptAt === undefined || t?.noPromptCache) return 'fresh';
  return now - lastPromptAt > expireAfterMs(t) ? 'expired' : 'fresh';
}
