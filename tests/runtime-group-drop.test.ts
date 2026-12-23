/**
 * Tests for dropVerdict — the pure drag-and-drop decision logic that decides
 * what dropping a session card onto a group header does.
 */
import { describe, it, expect } from 'vitest';
import { dropVerdict } from '../renderer/runtime-group-drop';

describe('dropVerdict', () => {

  it('onto a different runtime group → add-to-group (auto-evicts from prior)', () => {
    const v = dropVerdict({ kind: 'runtime', id: 'g2' }, 's1', 'X:\\dirA', 'g1', 'Other');
    expect(v.ok).toBe(true);
    expect(v.action).toBe('add-to-group');
  });

  it('onto its OWN folder while grouped → remove-from-group', () => {
    const v = dropVerdict({ kind: 'directory', id: 'X:\\dirA' }, 's1', 'X:\\dirA', 'g1', '', 'dirA');
    expect(v.ok).toBe(true);
    expect(v.action).toBe('remove-from-group');
    expect(v.msg).toContain('dirA');
  });
});
