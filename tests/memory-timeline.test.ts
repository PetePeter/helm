import { describe, expect, it } from 'vitest';
import type { MemorySummary } from '../src/types/memory.js';
import {
  buildMemoryHistogram,
  memoriesInTimelineRange,
} from '../renderer/memories/memory-timeline.js';

const DAY = 24 * 60 * 60 * 1000;

function memory(id: string, createdAt: number, updatedAt = createdAt): MemorySummary {
  return { id, tldr: id, createdAt, updatedAt, attachmentCount: 0 };
}

describe('memory timeline helpers', () => {

  it('filters inclusively and counts each memory in one histogram bucket', () => {
    const records = [memory('first', 0), memory('middle', 10 * DAY), memory('last', 20 * DAY)];
    const range = { start: 0, end: 20 * DAY };
    const buckets = buildMemoryHistogram(records, range);
    expect(buckets).toHaveLength(20);
    expect(buckets.reduce((total, bucket) => total + bucket.count, 0)).toBe(3);
    expect(memoriesInTimelineRange(records, { start: 10 * DAY, end: 20 * DAY }).map((item) => item.id))
      .toEqual(['middle', 'last']);
  });
});
