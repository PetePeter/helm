/**
 * The factory's messaging boundary, in ONE function every inter-session send path
 * asks (send text/input, clear/compact, drafts, Mess pokes).
 *
 * A factory is sealed both ways: nothing outside may talk in, and its members may
 * not talk out. Inside, role sessions speak freely; an attached ad hoc session (the
 * user's own way to reach the managers) may address only the factory manager or a
 * sequence manager. The user (desktop, phone, chat, the scheduler acting for them) is
 * not a session sender and is never restricted: pass `null` for them.
 */
import type { SessionInfo } from '../types/session.js';
import { ADHOC_ROLE_ID, FACTORY_MANAGER_ROLE_ID, SEQUENCE_MANAGER_ROLE_ID } from './role-manager.js';

export type MessagingParty = Pick<SessionInfo, 'id' | 'name' | 'factoryId' | 'factoryRoleId'>;
export type DeliveryVerdict = { allowed: true } | { allowed: false; reason: string };

const ALLOWED: DeliveryVerdict = { allowed: true };

const isAttachedAdhoc = (party: MessagingParty): boolean =>
  Boolean(party.factoryId) && (!party.factoryRoleId || party.factoryRoleId === ADHOC_ROLE_ID);

const isManager = (party: MessagingParty): boolean =>
  party.factoryRoleId === FACTORY_MANAGER_ROLE_ID || party.factoryRoleId === SEQUENCE_MANAGER_ROLE_ID;

export function canDeliver(
  sender: MessagingParty | null,
  target: MessagingParty,
  factoryName: (factoryId: string) => string,
): DeliveryVerdict {
  if (!sender || sender.id === target.id) return ALLOWED;
  if (!sender.factoryId && !target.factoryId) return ALLOWED;

  if (sender.factoryId !== target.factoryId) {
    if (target.factoryId) {
      return deny(`"${target.name}" works in factory ${factoryName(target.factoryId)}: attach a session to factory ${factoryName(target.factoryId)} to talk to its factory manager.`);
    }
    return deny(`You work in factory ${factoryName(sender.factoryId!)} and may only message sessions inside it ("${target.name}" is outside).`);
  }
  if (isAttachedAdhoc(sender) && !isManager(target) && !isAttachedAdhoc(target)) {
    return deny(`An attached ad hoc session may message only the factory manager or a sequence manager of factory ${factoryName(sender.factoryId!)}, not "${target.name}".`);
  }
  return ALLOWED;
}

function deny(reason: string): DeliveryVerdict {
  return { allowed: false, reason };
}
