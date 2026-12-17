import { factoryContextLimitsFor, type ContextLimits } from '../../src/session/context-limits.js';
import type { FactoryNode } from '../../src/types/factory.js';
import { allMembers } from './factory-tree.js';
import { useFactories } from '../stores/factories.js';

/** The amber/red limits the user set for this session's role and tool in its factory, if it is a member. */
export function memberContextLimitsIn(factories: readonly FactoryNode[], sessionId: string | undefined, cliType: string | undefined): ContextLimits | undefined {
  if (!sessionId || !cliType) return undefined;
  for (const factory of factories) {
    if (!factory.contextLimits) continue;
    const roleId = allMembers(factory.members).find(member => member.sessionId === sessionId)?.roleId;
    if (roleId) return factoryContextLimitsFor(factory, { factoryRoleId: roleId, cliType });
  }
  return undefined;
}

export function memberContextLimits(sessionId: string | undefined, cliType: string | undefined): ContextLimits | undefined {
  return memberContextLimitsIn(useFactories().factories, sessionId, cliType);
}
