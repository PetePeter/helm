/**
 * The compaction snapshot used to read the whole transcript, copy it, strip it
 * and persist twice, synchronously: 1-8 s gaps on the main thread per
 * compaction (median ~3 s over 256 real snapshots). The guard here is the
 * event loop itself: while a snapshot of a large log runs, a timer must keep
 * firing close to on time.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

vi.mock('../../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { HookTracker } from '../../../src/session/hooks/hook-tracker.js';
import { StateDetector } from '../../../src/session/state-detector.js';
import { SessionManager } from '../../../src/session/manager.js';
import { PlanManager } from '../../../src/session/plan-manager.js';
import { ArtifactManager } from '../../../src/session/artifact-manager.js';
import { ArtifactAttachmentManager } from '../../../src/session/artifact-attachment-manager.js';

const BUDGET_MS = 250;
let dir: string;

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A Claude-shaped log of roughly `megabytes` MB: prose turns plus bulky tool results. */
function writeTranscript(path: string, megabytes: number): void {
  const lines: string[] = [];
  const result = 'tool output line\n'.repeat(120);
  let size = 0;
  for (let i = 0; size < megabytes * 1024 * 1024; i++) {
    const record = i % 3 === 0
      ? { type: 'user', message: { role: 'user', content: `prompt ${i}: please continue with the next step` } }
      : i % 3 === 1
        ? { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `reply ${i} with some prose` }, { type: 'tool_use', name: 'Read', input: { file_path: `src/file-${i}.ts` } }] } }
        : { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: result }] } };
    const line = JSON.stringify(record);
    lines.push(line);
    size += line.length + 1;
  }
  writeFileSync(path, lines.join('\n'));
}

describe('compaction snapshot never holds the main thread', () => {
  it('keeps the event loop turning while a ~40 MB transcript is copied and stripped', async () => {
    dir = mkdtempSync(join(tmpdir(), 'helm-snapshot-nb-'));
    const transcript = join(dir, 'session.jsonl');
    writeTranscript(transcript, 40);

    const sessionManager = new SessionManager();
    sessionManager.addSession({ id: 's1', name: 'Worker', cliType: 'claude-code', processId: 1, createdAt: Date.now() });
    const attachments = new ArtifactAttachmentManager(dir);
    const artifacts = new ArtifactManager();
    const tracker = new HookTracker({
      stateDetector: new StateDetector(),
      sessionManager,
      planManager: new PlanManager(),
      flashAttention: () => undefined,
      handoverDelivery: { deliverFromPreCompact: () => undefined, peek: () => undefined } as never,
      artifactManager: artifacts,
      artifactAttachments: attachments,
    });

    // A 5 ms ticker: its worst gap is the longest the loop was held.
    let last = performance.now();
    let worstGap = 0;
    const ticker = setInterval(() => {
      const now = performance.now();
      worstGap = Math.max(worstGap, now - last);
      last = now;
    }, 5);

    const started = performance.now();
    await tracker.snapshot('s1', 'auto', transcript);
    const total = performance.now() - started;
    clearInterval(ticker);
    console.log(`[perf] snapshot of ${(statSync(transcript).size / 1e6).toFixed(0)} MB transcript: ${total.toFixed(0)} ms total, worst event-loop gap ${worstGap.toFixed(0)} ms`);

    expect(worstGap).toBeLessThan(BUDGET_MS);

    // And it still did the whole job.
    const [snapshot] = artifacts.getForSession('s1');
    const [attached] = attachments.list(snapshot.id);
    expect(attached.sizeBytes).toBe(statSync(transcript).size);
    expect(readFileSync(attachments.getPath(snapshot.id, attached.id)).equals(readFileSync(transcript))).toBe(true);
    expect(snapshot.versions[0].content).toContain('please continue with the next step');
    await attachments.drain();
    sessionManager.flushPersist();
  }, 120_000);
});
