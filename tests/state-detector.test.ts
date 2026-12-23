import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StateDetector } from '../src/session/state-detector';
import type { ActivityChange } from '../src/session/state-detector';

function processOutput(detector: StateDetector, sessionId: string, data: string): void {
  detector.armTurn(sessionId);
  detector.processOutput(sessionId, data);
}

describe('StateDetector', () => {
  let detector: StateDetector;

  beforeEach(() => {
    detector = new StateDetector();
  });

  describe('activity tracking', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      detector.dispose();
      vi.useRealTimers();
    });

    it('ignores repaint output outside a turn, even across an overnight interval', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);

      for (let hour = 0; hour < 8; hour++) {
        detector.processOutput('s1', 'a large TUI repaint that would usually promote activity');
        vi.advanceTimersByTime(60 * 60 * 1_000);
      }

      expect(handler).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'active' }));
    });

    it('promotes fallback output only in an armed turn and disarms at idle', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);

      detector.armTurn('s1');
      detector.processOutput('s1', 'a large chunk of output during a user turn');
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'active' }));

      vi.advanceTimersByTime(300_001);
      handler.mockClear();
      detector.processOutput('s1', 'a later TUI repaint after fallback idle');

      expect(handler).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'active' }));
    });

    it('resets timer on rapid output — only one inactive event after final silence', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);

      processOutput(detector, 's1', 'output1 that is definitely long enough to pass the threshold');
      handler.mockClear();

      // Output every 5s — timer keeps resetting
      vi.advanceTimersByTime(5_000);
      processOutput(detector, 's1', 'output2 that is definitely long enough to pass the threshold');

      vi.advanceTimersByTime(5_000);
      processOutput(detector, 's1', 'output3 that is definitely long enough to pass the threshold');

      // No inactive events during rapid output
      expect(handler).not.toHaveBeenCalled();

      // Now go silent for 10s
      vi.advanceTimersByTime(10_001);

      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 's1',
        level: 'inactive',
      }));
    });

    it('re-emits active after inactive→active transition', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);

      processOutput(detector, 's1', 'output1 that is definitely long enough to pass the threshold');
      handler.mockClear();

      // Go inactive
      vi.advanceTimersByTime(10_001);
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'inactive' }));
      handler.mockClear();

      // New output → active again
      processOutput(detector, 's1', 'output2 that is definitely long enough to pass the threshold');
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'active' }));
    });

    it('removeSession clears the activity timer — no late events', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);

      processOutput(detector, 's1', 'output that is definitely long enough to pass the threshold');
      handler.mockClear();

      detector.removeSession('s1');

      // Timer should have been cleared — no inactive event
      vi.advanceTimersByTime(60_000);
      expect(handler).not.toHaveBeenCalled();
    });

    it('does not emit idle if output resumes before idle timeout', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);

      processOutput(detector, 's1', 'output that is definitely long enough to pass the threshold');
      handler.mockClear();

      // Go inactive at 10s
      vi.advanceTimersByTime(10_001);
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'inactive' }));
      handler.mockClear();

      // Resume output at 30s — back to active, idle timer cancelled
      vi.advanceTimersByTime(20_000);
      processOutput(detector, 's1', 'more output that is definitely long enough to pass the threshold');
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'active' }));
      handler.mockClear();

      // Original idle timer would have fired, but was cancelled
      vi.advanceTimersByTime(300_000);
      // Should see inactive then idle from the new timers, not the old ones
      const idleCalls = handler.mock.calls.filter(([e]: [ActivityChange]) => e.level === 'idle');
      expect(idleCalls.length).toBe(1); // only from the new timer
    });
  });

  describe('markActive (input-triggered activity)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      detector.dispose();
      vi.useRealTimers();
    });

    it('resets inactivity timers so session stays active longer', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);

      processOutput(detector, 's1', 'output that is definitely long enough to pass the threshold');
      handler.mockClear();

      // At 8s, mark active (resets timers)
      vi.advanceTimersByTime(8_000);
      detector.markActive('s1');

      // Original inactive timer would fire at 10s (2s from now), but was reset
      vi.advanceTimersByTime(3_000);
      expect(handler).not.toHaveBeenCalled();

      // New inactive timer fires at 8s + 10s = 18s from start (7s from last advance)
      vi.advanceTimersByTime(7_001);
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'inactive' }));
    });
  });

  // -------------------------------------------------------------------------
  // Resize suppression — markResizing prevents activity promotion
  // -------------------------------------------------------------------------

  describe('resize suppression', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('does not promote a resize repaint when suppression clears (E9)', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);

      // A quiet shell (turn still armed after `dir`) redraws because WE resized it.
      detector.markResizing('s1');
      processOutput(detector, 's1', 'output during resize that is definitely long enough to pass the threshold');
      vi.advanceTimersByTime(1001);

      expect(handler).not.toHaveBeenCalledWith(expect.objectContaining({ level: 'active' }));
    });

    it('real output after the resize window still promotes', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);

      detector.markResizing('s1');
      processOutput(detector, 's1', 'output during resize that is definitely long enough to pass the threshold');
      vi.advanceTimersByTime(1001);
      processOutput(detector, 's1', 'real output after the resize that is definitely long enough to pass');

      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'active' }));
    });
  });

  // -------------------------------------------------------------------------
  // Switch/focus suppression — markSwitching prevents focus redraw activity
  // -------------------------------------------------------------------------

  describe('switch suppression', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('does not promote focus redraw output when switching clears', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);

      detector.markSwitching('s1');
      processOutput(detector, 's1', 'focus redraw output that is definitely long enough to pass the threshold');
      expect(handler).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1001);
      expect(handler).not.toHaveBeenCalled();
    });

    it('switch then resize does not falsely promote via promoteIfRecentOutput', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);

      // Simulate the real-world bug: switch triggers resize redraw
      detector.markSwitching('s1');
      processOutput(detector, 's1', 'resize redraw prompt that is definitely long enough to pass the threshold');

      // Resize fires during switching window (fit() runs 2 rAF frames after switch)
      detector.markResizing('s1');

      // Switching clears at 1s — does NOT call promoteIfRecentOutput
      vi.advanceTimersByTime(1001);

      // Resizing clears at 1s — calls promoteIfRecentOutput, but lastOutputAt
      // was NOT updated during switching, so there's no "recent" output to promote
      vi.advanceTimersByTime(1);
      expect(handler).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  describe('restore suppression', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      detector.dispose();
      vi.useRealTimers();
    });

    it('promotes to active when restore grace period clears and output arrived', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);

      detector.markRestored('s1');
      processOutput(detector, 's1', 'startup output during restore that is definitely long enough to pass the threshold');
      expect(handler).not.toHaveBeenCalled();

      // Grace period clears after 3s → promoteIfRecentOutput fires
      vi.advanceTimersByTime(3001);
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'active' }));
    });
  });

  // -------------------------------------------------------------------------
  // lastOutputAt in activity-change events
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Activity debounce — small output chunks are debounced to filter TUI noise
  // -------------------------------------------------------------------------

  describe('activity debounce', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      detector.dispose();
      vi.useRealTimers();
    });

    it('does not let continuous small chunks keep an active session green', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);

      processOutput(detector, 's1', 'large chunk that exceeds the threshold for immediate promotion');
      handler.mockClear();

      for (let elapsed = 0; elapsed < 10_000; elapsed += 100) {
        vi.advanceTimersByTime(100);
        processOutput(detector, 's1', 'tick');
      }

      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'inactive' }));
    });
  });

  describe('hooked sessions (hook events own the dot)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      detector.setHooked('s1', true);
    });

    afterEach(() => {
      detector.dispose();
      vi.useRealTimers();
    });

    it('never greens on PTY input or output — typing is not a submitted prompt', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);

      detector.markActive('s1');
      detector.processOutput('s1', 'a large chunk of output while the user types');
      vi.advanceTimersByTime(200);

      expect(handler).not.toHaveBeenCalled();
    });

    it('with no Stop, goes blue 10 min after the last hook and grey 5 min later', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);
      detector.markHookActivity('s1', 'hook PreToolUse');
      vi.advanceTimersByTime(5 * 60_000);
      detector.markHookActivity('s1', 'hook PostToolUse');
      handler.mockClear();

      vi.advanceTimersByTime(10 * 60_000 - 1);
      expect(handler).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2);
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'inactive' }));

      handler.mockClear();
      vi.advanceTimersByTime(5 * 60_000);
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'idle' }));
    });

    it('turn end (Stop or StopFailure) goes blue at once and grey 5 min later', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);
      detector.markHookActivity('s1', 'hook PreToolUse');
      handler.mockClear();

      detector.markHookTurnEnded('s1', 'hook StopFailure');
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'inactive' }));

      handler.mockClear();
      vi.advanceTimersByTime(299_999);
      expect(handler).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2);
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'idle' }));
    });
  });

  describe('freeze awareness', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(1_700_000_000_000);
    });

    afterEach(() => {
      detector.dispose();
      vi.useRealTimers();
    });

    it('ignores a late Stop hook while frozen without refreshing last output', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);
      detector.setHooked('s1', true);
      detector.markHookActivity('s1', 'hook PreToolUse');
      detector.setSessionFrozen('s1', true);
      const lastOutputAt = detector.getLastOutputTime('s1');

      handler.mockClear();
      vi.setSystemTime(lastOutputAt + 60_000);
      detector.markHookTurnEnded('s1', 'hook Stop');

      expect(detector.getLastOutputTime('s1')).toBe(lastOutputAt);
      expect(handler).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'inactive' }));
      expect(handler).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'active' }));
    });

    it('does not let the resize grace callback reactivate a frozen session', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);
      detector.markActive('s1');
      detector.markResizing('s1');
      detector.setSessionFrozen('s1', true);

      handler.mockClear();
      vi.advanceTimersByTime(1_001);

      expect(handler).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'active' }));
    });

    it('still shows real PTY output while frozen, then ages it to idle', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);
      detector.setSessionFrozen('s1', true);
      handler.mockClear();

      const outputAt = Date.now();
      detector.processOutput('s1', 'actual terminal output received while the session is frozen');

      expect(detector.getLastOutputTime('s1')).toBe(outputAt);
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 's1',
        level: 'active',
        lastOutputAt: outputAt,
      }));

      vi.advanceTimersByTime(300_001);
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'idle' }));
    });

    it('resumes hook activity after thaw', () => {
      const handler = vi.fn();
      detector.on('activity-change', handler);
      detector.setSessionFrozen('s1', true);
      detector.markHookActivity('s1', 'hook PreToolUse');
      expect(handler).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'active' }));

      detector.setSessionFrozen('s1', false);
      detector.markHookActivity('s1', 'hook PreToolUse');

      expect(handler).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', level: 'active' }));
    });
  });
});
