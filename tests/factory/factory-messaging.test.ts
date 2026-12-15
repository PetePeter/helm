import { describe, expect, it } from 'vitest';
import { canDeliver, type MessagingParty } from '../../src/session/factory-messaging.js';

const party = (id: string, factoryId?: string, factoryRoleId?: string): MessagingParty => ({
  id, name: id, ...(factoryId ? { factoryId } : {}), ...(factoryRoleId ? { factoryRoleId } : {}),
});
const names = (id: string) => (id === 'f1' ? 'Alpha' : id === 'f2' ? 'Beta' : id);

const outsider = party('outsider');
const fm = party('fm', 'f1', 'factory-manager');
const sm = party('sm', 'f1', 'sequence-manager');
const worker = party('worker', 'f1', 'worker');
const reviewer = party('reviewer', 'f1', 'reviewer');
const attached = party('attached', 'f1');
const attachedExplicit = party('attached2', 'f1', 'adhoc');
const otherFm = party('fm2', 'f2', 'factory-manager');
const plain = party('plain');
const operator: MessagingParty = { ...party('operator'), role: 'operator' };

describe('canDeliver', () => {
  const table: Array<[string, MessagingParty | null, MessagingParty, boolean]> = [
    ['the user reaches anyone, inside or outside a factory', null, worker, true],
    ['the user reaches an outside session', null, plain, true],
    ['two sessions outside any factory are unrestricted', outsider, plain, true],
    ['an outsider cannot reach a factory manager', outsider, fm, false],
    ['an outsider cannot reach a worker', outsider, worker, false],
    ['an outsider cannot reach an attached ad hoc member', outsider, attached, false],
    ['a member cannot reach an outsider (sealed both ways)', worker, outsider, false],
    ['the factory manager cannot reach an outsider', fm, outsider, false],
    ['an attached ad hoc member cannot reach an outsider', attached, outsider, false],
    ['another factory is outside too', otherFm, fm, false],
    ['and the other way round', fm, otherFm, false],
    ['role sessions speak freely: worker to its sequence manager', worker, sm, true],
    ['sequence manager to worker', sm, worker, true],
    ['worker to reviewer', worker, reviewer, true],
    ['factory manager to sequence manager', fm, sm, true],
    ['worker to factory manager', worker, fm, true],
    ['an attached ad hoc member reaches the factory manager', attached, fm, true],
    ['an attached ad hoc member reaches a sequence manager', attachedExplicit, sm, true],
    ['an attached ad hoc member cannot reach a worker', attached, worker, false],
    ['an attached ad hoc member cannot reach a reviewer', attached, reviewer, false],
    ['a manager may answer an attached ad hoc member', fm, attached, true],
    ['a sequence manager may answer an attached ad hoc member', sm, attachedExplicit, true],
    ['a worker may NOT message an attached ad hoc member', worker, attached, false],
    ['a reviewer may NOT message an attached ad hoc member', reviewer, attached, false],
    ['two attached ad hoc members may not message each other', attached, attachedExplicit, false],
    ['the voice operator counts as the user, into a factory', operator, worker, true],
    ['the voice operator counts as the user, to an attached member', operator, attached, true],
    ['a session may message itself', worker, worker, true],
  ];

  it.each(table)('%s', (_label, sender, target, allowed) => {
    expect(canDeliver(sender, target, names).allowed).toBe(allowed);
  });

  it('tells an outsider how to get in', () => {
    const verdict = canDeliver(outsider, fm, names);
    expect(verdict).toMatchObject({ allowed: false, reason: expect.stringContaining('attach a session to factory Alpha to talk to its factory manager') });
  });

  it('tells a member it is sealed in, and an attached ad hoc member who it may address', () => {
    expect(canDeliver(worker, outsider, names)).toMatchObject({ allowed: false, reason: expect.stringContaining('only message sessions inside it') });
    expect(canDeliver(attached, worker, names)).toMatchObject({ allowed: false, reason: expect.stringContaining('only the factory manager or a sequence manager') });
  });
});
