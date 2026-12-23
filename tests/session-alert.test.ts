/**
 * session-alert — the shared definition of "something happened".
 *
 * These assertions define the activity transitions that the phone notifier
 * reports to the user.
 */

import { describe, it, expect } from 'vitest';
import { alertKindForTransition } from '../src/session/session-alert';

describe('alertKindForTransition', () => {
  it('fires once when a working session stops working (turn ended)', () => {
    expect(alertKindForTransition('active', 'inactive')).toBe('completion');
    expect(alertKindForTransition('active', 'idle')).toBe('completion');
  });
});
