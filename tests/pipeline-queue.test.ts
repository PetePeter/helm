import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PipelineQueue, type HandoffEvent } from '../src/session/pipeline-queue';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('PipelineQueue', () => {
  let queue: PipelineQueue;

  beforeEach(() => {
    queue = new PipelineQueue();
  });

  describe('enqueue', () => {

    it('prevents duplicate enqueue of the same session', () => {
      queue.enqueue('s1');
      queue.enqueue('s1');
      expect(queue.length).toBe(1);
    });
  });

  describe('dequeue', () => {

    it('removes a middle element and preserves order of remaining', () => {
      queue.enqueue('s1');
      queue.enqueue('s2');
      queue.enqueue('s3');
      queue.dequeue('s2');
      expect(queue.getAll()).toEqual(['s1', 's3']);
    });
  });

  describe('triggerHandoff', () => {
    it('pops the next session and emits handoff event', () => {
      const handler = vi.fn();
      queue.on('handoff', handler);

      queue.enqueue('s-waiting');
      const result = queue.triggerHandoff('s-idle');

      expect(result).toEqual({ fromSessionId: 's-idle', toSessionId: 's-waiting' });
      expect(handler).toHaveBeenCalledWith({ fromSessionId: 's-idle', toSessionId: 's-waiting' });
      expect(queue.length).toBe(0);
    });

    it('processes multiple handoffs in sequence (FIFO)', () => {
      queue.enqueue('w1');
      queue.enqueue('w2');
      queue.enqueue('w3');

      const h1 = queue.triggerHandoff('idle1');
      expect(h1!.toSessionId).toBe('w1');

      const h2 = queue.triggerHandoff('idle2');
      expect(h2!.toSessionId).toBe('w2');

      const h3 = queue.triggerHandoff('idle3');
      expect(h3!.toSessionId).toBe('w3');

      const h4 = queue.triggerHandoff('idle4');
      expect(h4).toBeNull();
    });
  });
});
