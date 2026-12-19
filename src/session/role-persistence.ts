import { existsSync, readFileSync } from 'node:fs';
import * as YAML from 'yaml';
import { logger } from '../utils/logger.js';
import type { RoleDefinition } from '../types/factory.js';
import { atomicWriteFileSync, isRecord } from './persistence-utils.js';

export function saveRoles(roles: readonly RoleDefinition[], filePath: string): void {
  try {
    atomicWriteFileSync(filePath, YAML.stringify({ roles }));
  } catch (err) {
    logger.error(`[Roles] Failed to save: ${err}`);
  }
}

/** Malformed entries drop; RoleManager ignores unmarked built-ins and restores missing ones. */
export function loadRoles(filePath: string): RoleDefinition[] {
  try {
    if (!existsSync(filePath)) return [];
    const parsed = YAML.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed.roles)) return [];
    return parsed.roles.filter(isRole);
  } catch (err) {
    logger.error(`[Roles] Failed to load: ${err}`);
    return [];
  }
}

function isRole(value: unknown): value is RoleDefinition {
  return isRecord(value)
    && typeof value.id === 'string' && typeof value.name === 'string'
    && (value.write === 'none' || value.write === 'worktree' || value.write === 'any')
    && typeof value.canSpawn === 'boolean'
    && typeof value.brief === 'string'
    && Array.isArray(value.skills) && value.skills.every(skill => typeof skill === 'string')
    && (value.customised === undefined || value.customised === true)
    && (value.mcpAllow === undefined || (Array.isArray(value.mcpAllow) && value.mcpAllow.every(entry => typeof entry === 'string')))
    && (value.extraWriteRoots === undefined || (Array.isArray(value.extraWriteRoots) && value.extraWriteRoots.every(entry => typeof entry === 'string')));
}
