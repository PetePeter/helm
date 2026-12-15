/**
 * Settings form rules: which edited fields become a patch, and which input is
 * refused before it is sent. The backend validates again; this exists so a typo
 * is caught at the field instead of as a rejected round trip.
 */

import type { FactoryNode } from '../../src/types/factory.js';
import type { FactoryPatch } from './factory-source.js';

/** The editable fields as the form holds them (numbers arrive as input text). */
export interface FactorySettingsDraft {
  name: string;
  targetBranch: string;
  maxWorkers: number | string;
  pushToRemote: boolean;
}

export interface FactorySettingsResult {
  /** Only the fields that changed; empty means there is nothing to save. */
  patch: FactoryPatch;
  errors: Partial<Record<keyof FactorySettingsDraft, string>>;
}

/**
 * Mirrors the backend's MAX_FACTORY_WORKERS so a typo is caught at the field.
 * TODO(integration): import the backend constant instead of repeating it.
 */
export const MAX_WORKERS_LIMIT = 16;

export function draftFromFactory(factory: FactoryNode): FactorySettingsDraft {
  return {
    name: factory.name,
    targetBranch: factory.targetBranch,
    maxWorkers: factory.maxWorkers,
    pushToRemote: factory.pushToRemote,
  };
}

export function buildFactoryPatch(factory: FactoryNode, draft: FactorySettingsDraft): FactorySettingsResult {
  const patch: FactoryPatch = {};
  const errors: FactorySettingsResult['errors'] = {};

  const name = draft.name.trim();
  if (!name) errors.name = 'Name is required.';
  else if (name !== factory.name) patch.name = name;

  const branch = draft.targetBranch.trim();
  if (!branch) errors.targetBranch = 'Target branch is required.';
  else if (/\s/.test(branch)) errors.targetBranch = 'A branch name cannot contain spaces.';
  else if (branch !== factory.targetBranch) patch.targetBranch = branch;

  const raw = typeof draft.maxWorkers === 'string' ? draft.maxWorkers.trim() : draft.maxWorkers;
  const maxWorkers = typeof raw === 'string' ? (raw === '' ? NaN : Number(raw)) : raw;
  if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > MAX_WORKERS_LIMIT) {
    errors.maxWorkers = `Workers must be a whole number from 1 to ${MAX_WORKERS_LIMIT}.`;
  } else if (maxWorkers !== factory.maxWorkers) {
    patch.maxWorkers = maxWorkers;
  }

  if (draft.pushToRemote !== factory.pushToRemote) patch.pushToRemote = draft.pushToRemote;

  return { patch, errors };
}
