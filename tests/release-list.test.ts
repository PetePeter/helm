/**
 * ReleaseListCache — the GitHub-facing half of the version picker. A fake
 * fetch stands in for api.github.com so the real class's TTL, ETag,
 * rate-limit and offline behaviour is what's under test.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ReleaseListCache } from '../src/session/release-list.js';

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

describe('ReleaseListCache — offline', () => {

  it('serves the last good list, flagged stale, when a refresh fails', async () => {
    const { cache } = make([ok([{ tag_name: 'v1.0.0' }]), () => { throw new TypeError('fetch failed'); }]);
    await cache.get();
    now += TTL + 1;
    const result = await cache.get();
    expect(result.payload).toEqual([{ tag_name: 'v1.0.0' }]);
    expect(result.fresh).toBe(false);
    expect(result.error?.kind).toBe('offline');
  });
});

describe('ReleaseListCache — rate limits', () => {
  const resetAt = Math.floor(NOW0 / 1000) + 1800;
  const limited = () => new Response('{"message":"API rate limit exceeded"}', {
    status: 403,
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetAt) },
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

  it('does not mistake an unrelated 403 for a rate limit', async () => {
    const { cache } = make([() => new Response('forbidden', { status: 403, headers: { 'x-ratelimit-remaining': '42' } })]);
    const result = await cache.get();
    expect(result.error?.kind).toBe('http');
  });
});

describe('ReleaseListCache — bad responses', () => {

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

  for (const [] of failures) {
  }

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
});
