/**
 * ReleaseListCache — the network half of the version picker.
 *
 * Owns one question: "what does GitHub say the releases are right now?", with
 * the manners an unauthenticated client needs (60 requests/hour per IP):
 *
 * - results are reused for a short TTL, so opening Settings repeatedly is free;
 * - after the TTL it revalidates with the ETag — a 304 does not count against
 *   the quota;
 * - once GitHub says the quota is gone, it stops asking until the reset time;
 * - any failure (offline, rate limit, 5xx, junk body) falls back to the last
 *   good list, flagged not-fresh, so the picker keeps working off stale data
 *   instead of going blank.
 *
 * It never throws. Parsing the payload into rows is update-checker.ts's job;
 * this class only moves the raw array. fetch and the clock are injected.
 */

import { RELEASES_LIST_API_URL, type ReleaseListItem } from './update-checker.js';

export type ReleaseListErrorKind = 'offline' | 'rate-limited' | 'http' | 'malformed';

export interface ReleaseListError {
  kind: ReleaseListErrorKind;
  message: string;
  /** Epoch ms at which a rate-limited client may ask again. */
  retryAt?: number;
}

export interface ReleaseListFetch {
  /** The raw releases array, or null when nothing has ever been fetched. */
  payload: unknown[] | null;
  /** False when `payload` is a cached copy because the refresh failed. */
  fresh: boolean;
  error?: ReleaseListError;
}

export interface ReleaseListResult {
  packaged: boolean;
  current: string;
  /** Newest first. Empty when nothing was ever fetched (see `error`). */
  releases: ReleaseListItem[];
  /** Latest stable release that has a Windows installer — what the picker preselects. */
  defaultVersion: string | null;
  /** True when `releases` is a cached copy because the refresh failed. */
  stale: boolean;
  error?: ReleaseListError;
}

export type ReleaseFetch = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;

export interface ReleaseListCacheOptions {
  fetchFn: ReleaseFetch;
  now?: () => number;
  /** How long a fetched list is served without asking GitHub. Default 5 min. */
  ttlMs?: number;
}

const DEFAULT_TTL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** Used when GitHub rate-limits us but gives neither Retry-After nor a reset time. */
const FALLBACK_BACKOFF_MS = 15 * 60_000;

export class ReleaseListCache {
  private readonly fetchFn: ReleaseFetch;
  private readonly now: () => number;
  private readonly ttlMs: number;

  private payload: unknown[] | null = null;
  private etag: string | null = null;
  private fetchedAt = 0;
  private blockedUntil = 0;
  private rateLimit: ReleaseListError | null = null;
  private inflight: Promise<ReleaseListFetch> | null = null;

  constructor(options: ReleaseListCacheOptions) {
    this.fetchFn = options.fetchFn;
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  }

  /** `force` skips the TTL (a user pressed Refresh) but not the rate-limit block. */
  get(options: { force?: boolean } = {}): Promise<ReleaseListFetch> {
    if (this.inflight) return this.inflight;

    if (this.payload && !options.force && this.now() - this.fetchedAt < this.ttlMs) {
      return Promise.resolve({ payload: this.payload, fresh: true });
    }
    if (this.rateLimit && this.now() < this.blockedUntil) {
      return Promise.resolve(this.fallback(this.rateLimit));
    }

    this.inflight = this.request().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private fallback(error: ReleaseListError): ReleaseListFetch {
    return { payload: this.payload, fresh: false, error };
  }

  private async request(): Promise<ReleaseListFetch> {
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'helm-desktop' };
    if (this.etag && this.payload) headers['If-None-Match'] = this.etag;

    let response: Response;
    try {
      response = await this.fetchFn(RELEASES_LIST_API_URL, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
      return this.fallback({ kind: 'offline', message: `Could not reach GitHub (${error instanceof Error ? error.message : String(error)})` });
    }

    if (response.status === 304 && this.payload) {
      this.fetchedAt = this.now();
      return { payload: this.payload, fresh: true };
    }

    if (this.isRateLimited(response)) {
      const retryAt = this.retryAt(response);
      this.blockedUntil = retryAt;
      this.rateLimit = { kind: 'rate-limited', message: 'GitHub rate limit reached', retryAt };
      return this.fallback(this.rateLimit);
    }

    if (!response.ok) {
      return this.fallback({ kind: 'http', message: `GitHub answered HTTP ${response.status}` });
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return this.fallback({ kind: 'malformed', message: 'GitHub sent an unreadable release list' });
    }
    if (!Array.isArray(body)) {
      return this.fallback({ kind: 'malformed', message: 'GitHub sent an unexpected release list' });
    }

    this.payload = body;
    this.etag = response.headers.get('etag');
    this.fetchedAt = this.now();
    this.blockedUntil = 0;
    this.rateLimit = null;
    return { payload: body, fresh: true };
  }

  /** A 403 is only a rate limit when GitHub says the quota is spent; other 403s are real refusals. */
  private isRateLimited(response: Response): boolean {
    if (response.status === 429) return true;
    return response.status === 403
      && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after'));
  }

  private retryAt(response: Response): number {
    const retryAfter = Number(response.headers.get('retry-after'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) return this.now() + retryAfter * 1000;
    const reset = Number(response.headers.get('x-ratelimit-reset'));
    if (Number.isFinite(reset) && reset > 0) return reset * 1000;
    return this.now() + FALLBACK_BACKOFF_MS;
  }
}
