/**
 * ReleaseListCache — the GitHub-facing half of the version picker. A fake
 * fetch stands in for api.github.com so the real class's TTL, ETag,
 * rate-limit and offline behaviour is what's under test.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ReleaseListCache } from '../src/session/release-list.js';
import { RELEASES_LIST_API_URL } from '../src/session/update-checker.js';

const TTL = 5 * 60_000;
const NOW0 = 1_800_000_000_000;

interface Call { url: string; headers: Record<string, string> }

/** A scripted GitHub: each entry answers the next request. */
function fakeGithub(script: Array<() => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const fetchFn = async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url, headers: init?.headers ?? {} });
    const next = script[Math.min(calls.length - 1, script.length - 1)];
    return next();
  };
  return { calls, fetchFn };
}

const ok = (body: unknown, headers: Record<string, string> = {}) => () =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', ...headers } });

let now: number;
beforeEach(() => { now = NOW0; });

function make(script: Array<() => Response | Promise<Response>>) {
  const gh = fakeGithub(script);
  const cache = new ReleaseListCache({ fetchFn: gh.fetchFn, now: () => now, ttlMs: TTL });
  return { ...gh, cache };
}

describe('ReleaseListCache — happy path', () => {
  it('fetches the list endpoint with GitHub headers and returns the payload', async () => {
    const { cache, calls } = make([ok([{ tag_name: 'v1.0.0' }])]);
    const result = await cache.get();
    expect(result).toEqual({ payload: [{ tag_name: 'v1.0.0' }], fresh: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(RELEASES_LIST_API_URL);
    expect(calls[0].headers.Accept).toBe('application/vnd.github+json');
    expect(calls[0].headers['User-Agent']).toBe('helm-desktop');
  });

  it('serves repeat calls inside the TTL without touching GitHub', async () => {
    const { cache, calls } = make([ok([{ tag_name: 'v1.0.0' }])]);
    await cache.get();
    now += TTL - 1;
    const again = await cache.get();
    expect(again.fresh).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('revalidates with the ETag after the TTL and reuses the payload on 304', async () => {
    const { cache, calls } = make([
      ok([{ tag_name: 'v1.0.0' }], { ETag: 'W/"abc"' }),
      () => new Response(null, { status: 304 }),
    ]);
    await cache.get();
    now += TTL + 1;
    const again = await cache.get();
    expect(calls).toHaveLength(2);
    expect(calls[1].headers['If-None-Match']).toBe('W/"abc"');
    expect(again).toEqual({ payload: [{ tag_name: 'v1.0.0' }], fresh: true });
    // The 304 restarts the TTL window.
    now += TTL - 1;
    await cache.get();
    expect(calls).toHaveLength(2);
  });

  it('force revalidates inside the TTL but is still conditional', async () => {
    const { cache, calls } = make([ok([{ tag_name: 'v1.0.0' }], { ETag: '"e1"' }), () => new Response(null, { status: 304 })]);
    await cache.get();
    await cache.get({ force: true });
    expect(calls).toHaveLength(2);
    expect(calls[1].headers['If-None-Match']).toBe('"e1"');
  });

  it('takes the new payload when the list changed', async () => {
    const { cache } = make([ok([{ tag_name: 'v1.0.0' }], { ETag: '"e1"' }), ok([{ tag_name: 'v1.1.0' }, { tag_name: 'v1.0.0' }], { ETag: '"e2"' })]);
    await cache.get();
    now += TTL + 1;
    const next = await cache.get();
    expect(next.payload).toHaveLength(2);
  });

  it('coalesces concurrent callers into one request', async () => {
    const { cache, calls } = make([ok([])]);
    await Promise.all([cache.get(), cache.get(), cache.get()]);
    expect(calls).toHaveLength(1);
  });
});

describe('ReleaseListCache — offline', () => {
  it('reports offline with no payload when nothing is cached', async () => {
    const { cache } = make([() => { throw new TypeError('fetch failed'); }]);
    const result = await cache.get();
    expect(result.payload).toBeNull();
    expect(result.fresh).toBe(false);
    expect(result.error?.kind).toBe('offline');
  });

  it('serves the last good list, flagged stale, when a refresh fails', async () => {
    const { cache } = make([ok([{ tag_name: 'v1.0.0' }]), () => { throw new TypeError('fetch failed'); }]);
    await cache.get();
    now += TTL + 1;
    const result = await cache.get();
    expect(result.payload).toEqual([{ tag_name: 'v1.0.0' }]);
    expect(result.fresh).toBe(false);
    expect(result.error?.kind).toBe('offline');
  });

  it('recovers on the next call once the network is back (offline costs no quota)', async () => {
    const { cache, calls } = make([() => { throw new TypeError('fetch failed'); }, ok([{ tag_name: 'v1.0.0' }])]);
    await cache.get();
    const result = await cache.get();
    expect(calls).toHaveLength(2);
    expect(result).toEqual({ payload: [{ tag_name: 'v1.0.0' }], fresh: true });
  });
});

describe('ReleaseListCache — rate limits', () => {
  const resetAt = Math.floor(NOW0 / 1000) + 1800;
  const limited = () => new Response('{"message":"API rate limit exceeded"}', {
    status: 403,
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetAt) },
  });

  it('classifies a 403 with no quota left as rate-limited and reports when to retry', async () => {
    const { cache } = make([limited]);
    const result = await cache.get();
    expect(result.payload).toBeNull();
    expect(result.error).toMatchObject({ kind: 'rate-limited', retryAt: resetAt * 1000 });
  });

  it('stops asking GitHub until the reset time, then tries again', async () => {
    const { cache, calls } = make([limited, ok([{ tag_name: 'v1.0.0' }])]);
    await cache.get();
    now += 60_000;
    const blocked = await cache.get({ force: true });
    expect(calls).toHaveLength(1);
    expect(blocked.error?.kind).toBe('rate-limited');

    now = resetAt * 1000 + 1;
    const recovered = await cache.get();
    expect(calls).toHaveLength(2);
    expect(recovered.payload).toEqual([{ tag_name: 'v1.0.0' }]);
  });

  it('honours Retry-After on a 429', async () => {
    const { cache } = make([() => new Response('', { status: 429, headers: { 'retry-after': '120' } })]);
    const result = await cache.get();
    expect(result.error).toMatchObject({ kind: 'rate-limited', retryAt: NOW0 + 120_000 });
  });

  it('keeps showing the cached list while rate-limited', async () => {
    const { cache } = make([ok([{ tag_name: 'v1.0.0' }]), limited]);
    await cache.get();
    now += TTL + 1;
    const result = await cache.get();
    expect(result.payload).toEqual([{ tag_name: 'v1.0.0' }]);
    expect(result.fresh).toBe(false);
    expect(result.error?.kind).toBe('rate-limited');
  });

  it('does not mistake an unrelated 403 for a rate limit', async () => {
    const { cache } = make([() => new Response('forbidden', { status: 403, headers: { 'x-ratelimit-remaining': '42' } })]);
    const result = await cache.get();
    expect(result.error?.kind).toBe('http');
  });
});

describe('ReleaseListCache — bad responses', () => {
  it('reports other HTTP failures and keeps the cached list', async () => {
    const { cache } = make([ok([{ tag_name: 'v1.0.0' }]), () => new Response('boom', { status: 502 })]);
    await cache.get();
    now += TTL + 1;
    const result = await cache.get();
    expect(result.payload).toEqual([{ tag_name: 'v1.0.0' }]);
    expect(result.error).toMatchObject({ kind: 'http' });
    expect(result.error?.message).toContain('502');
  });

  it('refuses a non-array body and never caches it', async () => {
    const { cache, calls } = make([ok({ message: 'captive portal' }), ok([{ tag_name: 'v1.0.0' }])]);
    const bad = await cache.get();
    expect(bad.payload).toBeNull();
    expect(bad.error?.kind).toBe('malformed');
    const good = await cache.get();
    expect(calls).toHaveLength(2);
    expect(good.payload).toEqual([{ tag_name: 'v1.0.0' }]);
  });
});
