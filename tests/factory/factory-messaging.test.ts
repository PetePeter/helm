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
    ['an outsider reaches the factory manager', outsider, fm, true],
    ['an outsider reaches the factory manager of any factory', outsider, otherFm, true],
    ['an outsider cannot reach a sequence manager', outsider, sm, false],
    ['an outsider cannot reach a reviewer', outsider, reviewer, false],
    ['an outsider cannot reach a worker', outsider, worker, false],
    ['an outsider cannot reach an attached ad hoc member', outsider, attached, false],
    ['a member cannot reach an outsider (sealed both ways)', worker, outsider, false],
    ['the factory manager answers an outsider that messaged it', { ...fm, factoryRepliesTo: ['outsider'] }, outsider, true],
    ['the factory manager cannot open a conversation with an outsider', fm, outsider, false],
    ['a sequence manager cannot reach an outsider', sm, outsider, false],
    ['an attached ad hoc member cannot reach an outsider', attached, outsider, false],
    ['factory managers of different factories message each other', otherFm, fm, true],
    ['and the other way round', fm, otherFm, true],
    ['a factory manager cannot reach another factory\'s sequence manager', otherFm, sm, false],
    ['another factory\'s sequence manager cannot reach a factory manager', party('sm2', 'f2', 'sequence-manager'), fm, false],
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
    expect(canDeliver(sender, target, names, undefined, { message: true }).allowed).toBe(allowed);
  });

  it.each([
    ['outsider -> factory manager', outsider, fm],
    ['factory manager -> outsider', fm, outsider],
    ['factory manager -> other factory manager', fm, otherFm],
  ] as const)('the outside door is for messages only: %s is sealed for control', (_label, sender, target) => {
    expect(canDeliver(sender, target, names).allowed).toBe(false);
  });

  it('tells an outsider how to get in', () => {
    const verdict = canDeliver(outsider, worker, names, undefined, { message: true });
    expect(verdict).toMatchObject({ allowed: false, reason: expect.stringContaining('only its factory manager is reachable from outside factory Alpha') });
  });

  it('tells a member it is sealed in, and an attached ad hoc member who it may address', () => {
    expect(canDeliver(worker, outsider, names)).toMatchObject({ allowed: false, reason: expect.stringContaining('only message sessions inside it') });
    expect(canDeliver(attached, worker, names)).toMatchObject({ allowed: false, reason: expect.stringContaining('only the factory manager or a sequence manager') });
  });
});

describe('canDeliver: a profile is a wall of its own', () => {
  const inProfile = (profile: string, base: MessagingParty): MessagingParty => ({ ...base, userProfileId: profile });
  const cases: Array<[string, MessagingParty | null, MessagingParty, string | undefined, boolean]> = [
    ['two plain sessions of different profiles', inProfile('1', plain), inProfile('2', party('other')), undefined, false],
    ['an ad hoc session into another profile\'s factory manager', inProfile('1', outsider), inProfile('2', fm), undefined, false],
    ['a factory member into another profile, even to its own role', inProfile('1', worker), inProfile('2', sm), undefined, false],
    ['an attached ad hoc session into another profile\'s manager', inProfile('1', attached), inProfile('2', fm), undefined, false],
    ['the voice operator, which speaks for the user, into another profile', inProfile('1', operator), inProfile('2', plain), undefined, false],
    ['the user of profile 1 into profile 2', null, inProfile('2', plain), '1', false],
    ['the user of profile 1 into profile 1', null, inProfile('1', worker), '1', true],
    ['two sessions of the same profile keep the factory rules', inProfile('1', worker), inProfile('1', sm), undefined, true],
    ['and the factory seal still holds inside a profile', inProfile('1', outsider), inProfile('1', worker), undefined, false],
    ['an outsider never reaches a factory manager of another profile', inProfile('1', outsider), inProfile('2', fm), undefined, false],
    ['a row with no profile is not accused of being in another', outsider, plain, undefined, true],
  ];
  it.each(cases)('%s', (_label, sender, target, userProfileId, allowed) => {
    expect(canDeliver(sender, target, names, userProfileId).allowed).toBe(allowed);
  });

  it('says it is the profile, not the factory, that refuses', () => {
    expect(canDeliver(inProfile('1', plain), inProfile('2', fm), names)).toMatchObject({ allowed: false, reason: expect.stringContaining('another user profile') });
  });
});
