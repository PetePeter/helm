import { describe, expect, it } from 'vitest';
import { memberName } from '../../src/session/member-name.js';

const sm = { id: 'sequence-manager', name: 'Sequence manager' };
const fm = { id: 'factory-manager', name: 'Factory manager' };

describe('memberName', () => {
  it.each([
    [sm, 'Sequence manager SIP VoIP lines', 'SIP VoIP lines'],
    [sm, 'sequence-manager: SIP', 'SIP'],
    [sm, 'SM - telefony-app', 'telefony-app'],
    [fm, 'FM telefony', 'telefony'],
    [fm, 'Factory manager telefony', 'telefony'],
  ])('strips the role from %j "%s"', (role, given, expected) => {
    expect(memberName(role, given, 'fallback')).toBe(expected);
  });

  it('keeps a name that only starts with the same letters', () => {
    expect(memberName(fm, 'FMRadio work', 'x')).toBe('FMRadio work');
  });

  it('falls back to the work when the name is missing or only the role', () => {
    expect(memberName(sm, undefined, 'SIP VoIP lines')).toBe('SIP VoIP lines');
    expect(memberName(sm, 'Sequence manager', 'SIP VoIP lines')).toBe('SIP VoIP lines');
  });
});
