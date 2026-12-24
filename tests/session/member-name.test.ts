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
});
