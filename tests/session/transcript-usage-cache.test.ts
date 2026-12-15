import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TranscriptUsageCache, fsTranscriptIo, type TranscriptUsageIo } from '../../src/session/transcript-usage-cache.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'helm-usage-cache-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The real filesystem, with every call counted. */
function countingIo() {
  const calls = { statSync: 0, readSync: 0, stat: 0, read: 0 };
  const io: TranscriptUsageIo = {
    statSync: (path) => { calls.statSync++; return fsTranscriptIo.statSync(path); },
    readSync: (path, tailBytes) => { calls.readSync++; return fsTranscriptIo.readSync(path, tailBytes); },
    stat: (path) => { calls.stat++; return fsTranscriptIo.stat(path); },
    read: (path, tailBytes) => { calls.read++; return fsTranscriptIo.read(path, tailBytes); },
  };
  const total = () => calls.statSync + calls.readSync + calls.stat + calls.read;
  return { io, calls, total };
}

function reply(tokens: number): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-16T00:00:00Z',
    message: { role: 'assistant', content: [], usage: { input_tokens: tokens, output_tokens: 0 } },
  }) + '\n';
}

function transcript(name: string, ...tokens: number[]): string {
  const path = join(dir, name);
  writeFileSync(path, tokens.map(reply).join(''));
  return path;
}

const tokensOf = (result: ReturnType<TranscriptUsageCache['read']> | undefined) =>
  result?.status === 'usage' ? result.usage.contextTokens : undefined;

describe('TranscriptUsageCache.read (stat-validated)', () => {
  it('reads the tail once, then answers an unchanged file from one stat and no read', () => {
    const path = transcript('t.jsonl', 1_000);
    const { io, calls } = countingIo();
    const cache = new TranscriptUsageCache({ io });

    expect(tokensOf(cache.read(path))).toBe(1_000);
    expect(calls).toMatchObject({ statSync: 1, readSync: 1 });

    expect(tokensOf(cache.read(path))).toBe(1_000);
    expect(tokensOf(cache.read(path))).toBe(1_000);
    expect(calls).toMatchObject({ statSync: 3, readSync: 1 });
  });

  it('re-reads when the transcript grows, and again when it is rewritten the same size', () => {
    const path = transcript('t.jsonl', 1_000);
    const { io, calls } = countingIo();
    const cache = new TranscriptUsageCache({ io });
    cache.read(path);

    appendFileSync(path, reply(2_000));
    expect(tokensOf(cache.read(path))).toBe(2_000);
    expect(calls.readSync).toBe(2);

    // Same byte length, new content: only the modification time tells them apart.
    const before = fsTranscriptIo.statSync(path)!;
    writeFileSync(path, reply(1_000) + reply(3_000));
    utimesSync(path, new Date(), new Date(before.mtimeMs + 5_000)); // file clocks can be coarser than two quick writes
    expect(fsTranscriptIo.statSync(path)!.size).toBe(before.size);
    expect(tokensOf(cache.read(path))).toBe(3_000);
    expect(calls.readSync).toBe(3);
  });

  it('follows a transcript that disappears and comes back', () => {
    const path = transcript('t.jsonl', 1_000);
    const cache = new TranscriptUsageCache();
    expect(tokensOf(cache.read(path))).toBe(1_000);

    rmSync(path);
    expect(cache.read(path)).toEqual({ status: 'unavailable' });

    writeFileSync(path, reply(4_000));
    expect(tokensOf(cache.read(path))).toBe(4_000);
  });

  it('keeps a log with no usage yet as no-usage, not unavailable', () => {
    const path = join(dir, 'empty.jsonl');
    writeFileSync(path, JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }) + '\n');
    expect(new TranscriptUsageCache().read(path)).toEqual({ status: 'no-usage' });
  });
});

describe('TranscriptUsageCache.latest (no I/O on the call path)', () => {
  it('has nothing for a path it never read, and fills it in the background', async () => {
    const path = transcript('t.jsonl', 1_000);
    const { io, calls } = countingIo();
    const cache = new TranscriptUsageCache({ io });

    expect(cache.latest(path)).toBeUndefined();
    expect(calls).toMatchObject({ statSync: 0, readSync: 0 });

    await cache.whenIdle();
    expect(tokensOf(cache.latest(path))).toBe(1_000);
    expect(calls).toMatchObject({ statSync: 0, readSync: 0, stat: 1, read: 1 });
  });

  it('does no file I/O at all while the entry is fresh, even if the file vanished', async () => {
    const path = transcript('t.jsonl', 1_000);
    const { io, total } = countingIo();
    let now = 10_000;
    const cache = new TranscriptUsageCache({ io, now: () => now, revalidateAfterMs: 2_000 });
    cache.read(path);
    const warm = total();

    rmSync(path); // proves the answers below are not read from disk
    for (let i = 0; i < 50; i++) {
      now += 10;
      expect(tokensOf(cache.latest(path))).toBe(1_000);
    }
    await cache.whenIdle();
    expect(total()).toBe(warm);
  });

  it('revalidates a stale entry with one async stat and no read when nothing changed', async () => {
    const path = transcript('t.jsonl', 1_000);
    const { io, calls } = countingIo();
    let now = 10_000;
    const cache = new TranscriptUsageCache({ io, now: () => now, revalidateAfterMs: 2_000 });
    cache.read(path);

    now += 2_000;
    expect(tokensOf(cache.latest(path))).toBe(1_000);
    await cache.whenIdle();

    expect(calls).toMatchObject({ statSync: 1, readSync: 1, stat: 1, read: 0 });
    // The check restarts the clock: the next call is free again.
    expect(tokensOf(cache.latest(path))).toBe(1_000);
    await cache.whenIdle();
    expect(calls.stat).toBe(1);
  });

  it('serves the old value immediately when the transcript changed, then the new one after one async read', async () => {
    const path = transcript('t.jsonl', 1_000);
    const { io, calls } = countingIo();
    let now = 10_000;
    const cache = new TranscriptUsageCache({ io, now: () => now, revalidateAfterMs: 2_000 });
    cache.read(path);

    appendFileSync(path, reply(2_000));
    now += 2_000;
    // A burst of list calls before the refresh lands: one refresh, no blocking.
    for (let i = 0; i < 10; i++) expect(tokensOf(cache.latest(path))).toBe(1_000);
    await cache.whenIdle();

    expect(tokensOf(cache.latest(path))).toBe(2_000);
    expect(calls).toMatchObject({ readSync: 1, stat: 1, read: 1 });
  });

  it('marks a vanished transcript unavailable once revalidated', async () => {
    const path = transcript('t.jsonl', 1_000);
    let now = 10_000;
    const cache = new TranscriptUsageCache({ now: () => now, revalidateAfterMs: 2_000 });
    cache.read(path);

    rmSync(path);
    now += 2_000;
    cache.latest(path);
    await cache.whenIdle();
    expect(cache.latest(path)).toEqual({ status: 'unavailable' });
  });

  it('shares what the sync read learned, so a background refresh does not read it twice', async () => {
    const path = transcript('t.jsonl', 1_000);
    const { io, calls } = countingIo();
    const cache = new TranscriptUsageCache({ io });
    cache.read(path);

    expect(tokensOf(await cache.refresh(path))).toBe(1_000);
    expect(calls).toMatchObject({ readSync: 1, read: 0 });
  });

  it('forgets the oldest paths beyond maxEntries', () => {
    const cache = new TranscriptUsageCache({ maxEntries: 2, revalidateAfterMs: 1e12 });
    const [a, b, c] = ['a', 'b', 'c'].map((name, i) => transcript(`${name}.jsonl`, 100 * (i + 1)));
    cache.read(a); cache.read(b); cache.read(c);

    expect(cache.latest(a)).toBeUndefined();
    expect(tokensOf(cache.latest(b))).toBe(200);
    expect(tokensOf(cache.latest(c))).toBe(300);
  });
});
