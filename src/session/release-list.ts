/**
 * ReleaseListCache — the network half of the version picker.
 *
 * Owns one question: "what does GitHub say the releases are right now?", with
 * the manners an unauthenticated client needs (60 requests/hour per IP):
 *
 * - the list can span several pages (100 per page): `Link: rel="next"` is
 *   followed, up to MAX_RELEASE_PAGES, and only to GitHub's own releases
 *   endpoint for this repo;
 * - results are reused for a short TTL, so opening Settings repeatedly is free;
 * - after the TTL every page revalidates with its own ETag — a 304 does not
 *   count against the quota;
 * - once GitHub says the quota is gone, it stops asking until the reset time;
 * - after any other failure (offline, 5xx, junk body) it waits a short
 *   backoff before asking again, unless the caller forces a refresh;
 * - any failure falls back to the last good, complete list, flagged
 *   not-fresh, so the picker keeps working off stale data instead of going
 *   blank. A refresh either replaces the whole list or none of it.
 *
 * It never throws. Parsing the payload into rows is update-checker.ts's job;
 * this class only moves the raw array. fetch and the clock are injected.
 */

import { RELEASES_LIST_API_URL, type ReleaseListItem } from './update-checker.js';
import { APK_REPO } from '../mobile/apk-release.js';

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
  /** The newest listed release — what the picker preselects. */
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
  /** How long a non-forced call waits after a failure before asking again. Default 30 s. */
  backoffMs?: number;
}

/** Pages followed per refresh. 5 x 100 releases is far past what the picker can use. */
export const MAX_RELEASE_PAGES = 5;

const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_BACKOFF_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** Used when GitHub rate-limits us but gives neither Retry-After nor a reset time. */
const FALLBACK_BACKOFF_MS = 15 * 60_000;

/**
 * GitHub paginates `repos/OWNER/REPO/releases` through `repositories/<id>/releases`
 * URLs, so both spellings are the same endpoint. Anything else is not followed.
 */
const RELEASES_PATH_RE = new RegExp(`^/(?:repos/${APK_REPO}|repositories/\\d+)/releases$`);

interface CachedPage {
  etag: string | null;
  items: unknown[];
  /** The next page's URL, already validated; null on the last page. */
  next: string | null;
}

export class ReleaseListCache {
  private readonly fetchFn: ReleaseFetch;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly backoffMs: number;

  /** The pages of the last complete refresh, by request URL (each keeps its own ETag). */
  private pages = new Map<string, CachedPage>();
  private payload: unknown[] | null = null;
  private fetchedAt = 0;
  private blockedUntil = 0;
  private rateLimit: ReleaseListError | null = null;
  private backoffUntil = 0;
  private lastError: ReleaseListError | null = null;
  private inflight: Promise<ReleaseListFetch> | null = null;

  constructor(options: ReleaseListCacheOptions) {
    this.fetchFn = options.fetchFn;
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  }

  /**
   * `force` skips the TTL and the failure backoff (a user pressed Refresh, or
   * an install needs a release that is not in the list yet) but never the
   * rate-limit block.
   */
  get(options: { force?: boolean } = {}): Promise<ReleaseListFetch> {
    if (this.inflight) return this.inflight;

    if (this.payload && !options.force && this.now() - this.fetchedAt < this.ttlMs) {
      return Promise.resolve({ payload: this.payload, fresh: true });
    }
    if (this.rateLimit && this.now() < this.blockedUntil) {
      return Promise.resolve(this.fallback(this.rateLimit));
    }
    if (!options.force && this.lastError && this.now() < this.backoffUntil) {
      return Promise.resolve(this.fallback(this.lastError));
    }

    this.inflight = this.refresh().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private fallback(error: ReleaseListError): ReleaseListFetch {
    return { payload: this.payload, fresh: false, error };
  }

  private fail(error: ReleaseListError): ReleaseListFetch {
    this.lastError = error;
    this.backoffUntil = this.now() + this.backoffMs;
    return this.fallback(error);
  }

  /** Fetch every page; commit only if all of them arrived. */
  private async refresh(): Promise<ReleaseListFetch> {
    const fetched = new Map<string, CachedPage>();
    const items: unknown[] = [];
    let url: string | null = RELEASES_LIST_API_URL;

    while (url && fetched.size < MAX_RELEASE_PAGES && !fetched.has(url)) {
      const outcome = await this.fetchPage(url);
      if ('error' in outcome) return outcome.error;
      fetched.set(url, outcome.page);
      items.push(...outcome.page.items);
      url = outcome.page.next;
    }

    this.pages = fetched;
    this.payload = items;
    this.fetchedAt = this.now();
    this.blockedUntil = 0;
    this.rateLimit = null;
    this.backoffUntil = 0;
    this.lastError = null;
    return { payload: items, fresh: true };
  }

  private async fetchPage(url: string): Promise<{ page: CachedPage } | { error: ReleaseListFetch }> {
    const cached = this.pages.get(url);
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'helm-desktop' };
    if (cached?.etag) headers['If-None-Match'] = cached.etag;

    let response: Response;
    try {
      response = await this.fetchFn(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
      return { error: this.fail({ kind: 'offline', message: `Could not reach GitHub (${error instanceof Error ? error.message : String(error)})` }) };
    }

    if (response.status === 304 && cached) return { page: cached };

    if (this.isRateLimited(response)) {
      const retryAt = this.retryAt(response);
      this.blockedUntil = retryAt;
      this.rateLimit = { kind: 'rate-limited', message: 'GitHub rate limit reached', retryAt };
      return { error: this.fallback(this.rateLimit) };
    }

    if (!response.ok) {
      return { error: this.fail({ kind: 'http', message: `GitHub answered HTTP ${response.status}` }) };
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { error: this.fail({ kind: 'malformed', message: 'GitHub sent an unreadable release list' }) };
    }
    if (!Array.isArray(body)) {
      return { error: this.fail({ kind: 'malformed', message: 'GitHub sent an unexpected release list' }) };
    }
    return { page: { etag: response.headers.get('etag'), items: body, next: nextPageUrl(response.headers.get('link')) } };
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

/**
 * The `rel="next"` target of a Link header, or null — also null when the URL
 * is not GitHub's own releases endpoint, so a hostile or odd header can end
 * the walk but never redirect it.
 */
function nextPageUrl(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(/,\s*(?=<)/)) {
    const match = part.match(/^\s*<([^>]+)>\s*;(?:.*;)?\s*rel="?next"?/i);
    if (!match) continue;
    try {
      const target = new URL(match[1]);
      if (target.origin === 'https://api.github.com' && RELEASES_PATH_RE.test(target.pathname)) return target.href;
    } catch {
      // not a URL — ignore
    }
    return null;
  }
  return null;
}
