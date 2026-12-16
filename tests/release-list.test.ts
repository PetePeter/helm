/**
 * ReleaseListCache — the GitHub-facing half of the version picker. A fake
 * fetch stands in for api.github.com so the real class's TTL, ETag,
 * rate-limit and offline behaviour is what's under test.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ReleaseListCache, MAX_RELEASE_PAGES } from '../src/session/release-list.js';
import { RELEASES_LIST_API_URL } from '../src/session/update-checker.js';

const TTL = 5 * 60_000;
const NOW0 = 1_800_000_000_000;
const BACKOFF = 30_000;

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

  it('recovers once the backoff has passed and the network is back', async () => {
    const { cache, calls } = make([() => { throw new TypeError('fetch failed'); }, ok([{ tag_name: 'v1.0.0' }])]);
    await cache.get();
    now += BACKOFF;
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
    now += BACKOFF;
    const good = await cache.get();
    expect(calls).toHaveLength(2);
    expect(good.payload).toEqual([{ tag_name: 'v1.0.0' }]);
  });
});


describe('ReleaseListCache — backoff after a failure', () => {
  const failures: Array<[string, () => Response | Promise<Response>]> = [
    ['offline', () => { throw new TypeError('fetch failed'); }],
    ['a 5xx', () => new Response('boom', { status: 503 })],
    ['a junk body', () => new Response('{"message":"portal"}', { status: 200 })],
  ];

  for (const [label, fail] of failures) {
    it(`does not re-ask GitHub within 30 s of ${label}, repeats the error, then tries again`, async () => {
      const { cache, calls } = make([fail, ok([{ tag_name: 'v1.0.0' }])]);
      const first = await cache.get();
      now += BACKOFF - 1;
      const held = await cache.get();
      expect(calls).toHaveLength(1);
      expect(held.error).toEqual(first.error);
      expect(held.payload).toBeNull();

      now += 1;
      const recovered = await cache.get();
      expect(calls).toHaveLength(2);
      expect(recovered.payload).toEqual([{ tag_name: 'v1.0.0' }]);
    });
  }

  it('lets a forced refresh through the backoff', async () => {
    const { cache, calls } = make([() => { throw new TypeError('fetch failed'); }, ok([{ tag_name: 'v1.0.0' }])]);
    await cache.get();
    const result = await cache.get({ force: true });
    expect(calls).toHaveLength(2);
    expect(result.payload).toEqual([{ tag_name: 'v1.0.0' }]);
  });

  it('keeps serving the cached list during the backoff', async () => {
    const { cache, calls } = make([ok([{ tag_name: 'v1.0.0' }]), () => new Response('boom', { status: 502 })]);
    await cache.get();
    now += TTL + 1;
    await cache.get();
    const held = await cache.get();
    expect(calls).toHaveLength(2);
    expect(held.payload).toEqual([{ tag_name: 'v1.0.0' }]);
    expect(held.fresh).toBe(false);
  });

  it('forgets a rate limit once a later revalidation answers 304', async () => {
    const reset = Math.floor(NOW0 / 1000) + 600;
    const limited = () => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } });
    const { cache, calls } = make([
      ok([{ tag_name: 'v1.0.0' }], { ETag: '"e1"' }),
      limited,
      () => new Response(null, { status: 304 }),
      () => { throw new TypeError('fetch failed'); },
    ]);
    await cache.get();
    now += TTL + 1;
    expect((await cache.get()).error?.kind).toBe('rate-limited');
    now = reset * 1000 + 1;
    const recovered = await cache.get();
    expect(recovered).toEqual({ payload: [{ tag_name: 'v1.0.0' }], fresh: true });
    now += TTL + 1;
    // The next failure is reported as what it is, not as the old rate limit.
    expect((await cache.get()).error?.kind).toBe('offline');
    expect(calls).toHaveLength(4);
  });
});

describe('ReleaseListCache — pagination', () => {
  const page = (items: unknown[], next?: string, headers: Record<string, string> = {}) =>
    ok(items, { ...(next ? { Link: `<${next}>; rel="next", <https://api.github.com/repositories/1/releases?per_page=100&page=9>; rel="last"` } : {}), ...headers });
  const PAGE2 = 'https://api.github.com/repositories/42/releases?per_page=100&page=2';
  const PAGE3 = 'https://api.github.com/repositories/42/releases?per_page=100&page=3';

  it('follows rel="next" and returns every page in order', async () => {
    const { cache, calls } = make([
      page([{ tag_name: 'v3.0.0' }], PAGE2),
      page([{ tag_name: 'v2.0.0' }], PAGE3),
      page([{ tag_name: 'v1.0.0' }]),
    ]);
    const result = await cache.get();
    expect(calls.map(c => c.url)).toEqual([RELEASES_LIST_API_URL, PAGE2, PAGE3]);
    expect(result.payload).toEqual([{ tag_name: 'v3.0.0' }, { tag_name: 'v2.0.0' }, { tag_name: 'v1.0.0' }]);
    expect(result.fresh).toBe(true);
  });

  it('stops at the page cap even if GitHub keeps offering a next page', async () => {
    let n = 0;
    const endless = () => {
      n += 1;
      return new Response(JSON.stringify([{ tag_name: `v${n}.0.0` }]), {
        status: 200,
        headers: { Link: `<https://api.github.com/repositories/42/releases?per_page=100&page=${n + 1}>; rel="next"` },
      });
    };
    const { cache, calls } = make([endless]);
    const result = await cache.get();
    expect(MAX_RELEASE_PAGES).toBe(5);
    expect(calls).toHaveLength(5);
    expect(result.payload).toHaveLength(5);
    expect(result.fresh).toBe(true);
  });

  it('does not loop on a next link that points back at a page it already has', async () => {
    const { cache, calls } = make([page([{ tag_name: 'v2.0.0' }], PAGE2), page([{ tag_name: 'v1.0.0' }], PAGE2)]);
    const result = await cache.get();
    expect(calls).toHaveLength(2);
    expect(result.payload).toHaveLength(2);
  });

  it('never follows a next link that leaves api.github.com or the Helm releases endpoint', async () => {
    const hostile = [
      'https://evil.example.com/repos/PetePeter/helm/releases?page=2',
      'http://api.github.com/repos/PetePeter/helm/releases?page=2',
      'https://api.github.com/repos/someone/else/releases?page=2',
      'https://api.github.com/user/emails',
      'not a url',
    ];
    for (const next of hostile) {
      const { cache, calls } = make([page([{ tag_name: 'v1.0.0' }], next)]);
      const result = await cache.get();
      expect(calls, next).toHaveLength(1);
      expect(result.payload, next).toEqual([{ tag_name: 'v1.0.0' }]);
    }
  });

  it('accepts the /repos/PetePeter/helm form of the next link too', async () => {
    const { cache, calls } = make([
      page([{ tag_name: 'v2.0.0' }], 'https://api.github.com/repos/PetePeter/helm/releases?per_page=100&page=2'),
      page([{ tag_name: 'v1.0.0' }]),
    ]);
    await cache.get();
    expect(calls).toHaveLength(2);
  });

  it('revalidates each page with its own ETag and rebuilds the whole list from 304s', async () => {
    const notModified = () => new Response(null, { status: 304 });
    const { cache, calls } = make([
      page([{ tag_name: 'v2.0.0' }], PAGE2, { ETag: '"p1"' }),
      page([{ tag_name: 'v1.0.0' }], undefined, { ETag: '"p2"' }),
      notModified,
      notModified,
    ]);
    await cache.get();
    now += TTL + 1;
    const again = await cache.get();
    expect(calls.map(c => c.url)).toEqual([RELEASES_LIST_API_URL, PAGE2, RELEASES_LIST_API_URL, PAGE2]);
    expect(calls[2].headers['If-None-Match']).toBe('"p1"');
    expect(calls[3].headers['If-None-Match']).toBe('"p2"');
    expect(again.payload).toEqual([{ tag_name: 'v2.0.0' }, { tag_name: 'v1.0.0' }]);
    expect(again.fresh).toBe(true);
  });

  it('never half-updates: a failure on page 2 keeps the previous complete list', async () => {
    const { cache } = make([
      page([{ tag_name: 'v2.0.0' }], PAGE2),
      page([{ tag_name: 'v1.0.0' }]),
      page([{ tag_name: 'v3.0.0' }], PAGE2),
      () => { throw new TypeError('fetch failed'); },
    ]);
    await cache.get();
    now += TTL + 1;
    const result = await cache.get();
    expect(result.payload).toEqual([{ tag_name: 'v2.0.0' }, { tag_name: 'v1.0.0' }]);
    expect(result.fresh).toBe(false);
    expect(result.error?.kind).toBe('offline');
  });

  it('returns no list at all when page 2 fails on the very first load', async () => {
    const { cache } = make([page([{ tag_name: 'v2.0.0' }], PAGE2), () => new Response('boom', { status: 500 })]);
    const result = await cache.get();
    expect(result.payload).toBeNull();
    expect(result.error?.kind).toBe('http');
  });

  it('treats a rate limit on a later page like any other: keep the old list, back off', async () => {
    const reset = Math.floor(NOW0 / 1000) + 900;
    const { cache, calls } = make([
      page([{ tag_name: 'v1.0.0' }]),
      page([{ tag_name: 'v2.0.0' }], PAGE2),
      () => new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } }),
    ]);
    await cache.get();
    now += TTL + 1;
    const result = await cache.get();
    expect(result.error).toMatchObject({ kind: 'rate-limited', retryAt: reset * 1000 });
    expect(result.payload).toEqual([{ tag_name: 'v1.0.0' }]);
    await cache.get({ force: true });
    expect(calls).toHaveLength(3);
  });
});
