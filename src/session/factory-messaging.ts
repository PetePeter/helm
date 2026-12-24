/**
 * The factory's messaging boundary, in ONE function every inter-session send path
 * asks (send text/input, clear/compact, drafts).
 *
 * A factory is sealed both ways: nothing outside may talk in, and its members may
 * not talk out, with one door for messages only (`{ message: true }`: send text or raw input, drafts):
 * a session outside every factory may message any factory's factory manager, and
 * that manager may message any session outside every factory (the user's call: it starts conversations too); factory managers of different factories may message each other. Control (clear, close, rename...) keeps the full seal. Inside, role sessions speak freely; an attached ad hoc session (the
 * user's own way to reach the managers) may address only the factory manager or a
 * sequence manager, and only a manager may answer one: attached ad hoc and manager are the
 * only pair, in both directions. The user (desktop, phone, chat) is not a session sender and is
 * never restricted: pass `null` for them; the voice operator speaks for the user and counts as them.
 */
import type { SessionInfo } from '../types/session.js';
import { ADHOC_ROLE_ID, FACTORY_MANAGER_ROLE_ID, SEQUENCE_MANAGER_ROLE_ID } from './role-manager.js';

export type MessagingParty = Pick<SessionInfo, 'id' | 'name'> & Partial<Pick<SessionInfo, 'factoryId' | 'factoryRoleId' | 'role' | 'userProfileId' | 'helperForFactoryId'>> & {
  /** A shell outside every factory (isShellCliType): any session may message, drive and close it. */
  shell?: boolean;
};
export type DeliveryVerdict = { allowed: true } | { allowed: false; reason: string };

const ALLOWED: DeliveryVerdict = { allowed: true };

const isAttachedAdhoc = (party: MessagingParty): boolean =>
  Boolean(party.factoryId) && (!party.factoryRoleId || party.factoryRoleId === ADHOC_ROLE_ID);

const isManager = (party: MessagingParty): boolean =>
  party.factoryRoleId === FACTORY_MANAGER_ROLE_ID || party.factoryRoleId === SEQUENCE_MANAGER_ROLE_ID;

/**
 * `userProfileId` is the profile of the USER when `sender` is null (desktop, phone, chat): "the user is
 * always allowed" means a user in the same profile. A profile is a wall of its own, outside the factory
 * seal: a session never reaches another profile's session, an ad hoc one or the voice operator included.
 */
export function canDeliver(
  sender: MessagingParty | null,
  target: MessagingParty,
  factoryName: (factoryId: string) => string,
  userProfileId?: string,
  options: { message?: boolean } = {},
): DeliveryVerdict {
  const senderProfile = sender ? sender.userProfileId : userProfileId;
  if (senderProfile && target.userProfileId && senderProfile !== target.userProfileId) {
    return deny(`"${target.name}" belongs to another user profile: sessions never reach across profiles.`);
  }
  if (!sender || sender.id === target.id || sender.role === 'operator') return ALLOWED;
  if (!sender.factoryId && !target.factoryId) return ALLOWED;
  // A shell outside every factory is a tool, not a party to the seal: any member may drive and close it (the user's call).
  if (target.shell && !target.factoryId) return ALLOWED;

  // A helper is in no factory, so its rights stay ad hoc; its own factory manager still controls and closes it.
  if (target.helperForFactoryId && target.helperForFactoryId === sender.factoryId && sender.factoryRoleId === FACTORY_MANAGER_ROLE_ID) return ALLOWED;

  if (sender.factoryId !== target.factoryId) {
    if (options.message && !sender.factoryId && target.factoryRoleId === FACTORY_MANAGER_ROLE_ID) return ALLOWED;
    if (options.message && !target.factoryId && sender.factoryRoleId === FACTORY_MANAGER_ROLE_ID) return ALLOWED;
    // Factory managers coordinate cross-factory dependencies directly, without a relay.
    if (options.message && sender.factoryRoleId === FACTORY_MANAGER_ROLE_ID && target.factoryRoleId === FACTORY_MANAGER_ROLE_ID) return ALLOWED;
    if (target.factoryId) {
      return deny(`"${target.name}" works in factory ${factoryName(target.factoryId)}: only its factory manager is reachable from outside factory ${factoryName(target.factoryId)}, and only by message (session_send_text, session_send_input, or a draft).`);
    }
    return deny(`You work in factory ${factoryName(sender.factoryId!)} and may only message sessions inside it ("${target.name}" is outside).`);
  }
  if (isAttachedAdhoc(sender) && !isManager(target)) {
    return deny(`An attached ad hoc session may message only the factory manager or a sequence manager of factory ${factoryName(sender.factoryId!)}, not "${target.name}".`);
  }
  if (isAttachedAdhoc(target) && !isManager(sender)) {
    return deny(`"${target.name}" is an ad hoc session attached to factory ${factoryName(target.factoryId!)}: only its factory manager or a sequence manager may message it, not "${sender.name}". Report to your superior instead.`);
  }
  return ALLOWED;
}

function deny(reason: string): DeliveryVerdict {
  return { allowed: false, reason };
}
