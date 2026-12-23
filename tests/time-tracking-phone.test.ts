/** Which phone calls count as the user's time, and where. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));

import { phoneActivityTarget, timesheetQuery } from '../src/electron/ipc/time-tracking-handlers.js';
import type { TimeSlot } from '../src/session/time-tracker.js';

const planDir = (id: string) => (id === 'plan-1' ? 'C:/proj' : null);

describe('phoneActivityTarget', () => {

  it('leaves a phone message to the delivery path, which already credits it (no double count)', () => {
    expect(phoneActivityTarget('session_send_text', { sessionId: 's1', text: 'hi' }, planDir)).toBeNull();
  });
});

describe('timesheetQuery (the phone Time tab)', () => {
  const day = new Date(2026, 8, 28, 9).getTime();
  const slots: TimeSlot[] = [
    { start: day, kind: 'user', projectKey: 'pA', projectName: 'Alpha', dir: 'C:/a' },
    { start: day, kind: 'ai', projectKey: 'pA', projectName: 'Alpha', dir: 'C:/a' },
  ];
  const tracker = { query: (from: number, to: number) => slots.filter(s => s.start >= from && s.start < to) };

  it('rejects a malformed ask', () => {
    expect(() => timesheetQuery(tracker, { period: 'year', anchor: day })).toThrow(/period/);
    expect(() => timesheetQuery(tracker, null)).toThrow();
  });
});
