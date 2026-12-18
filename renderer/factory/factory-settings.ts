/**
 * Settings and New factory form rules: which edited fields become a patch, and which input is
 * refused before it is sent. The backend validates again; this exists so a typo
 * is caught at the field instead of as a rejected round trip.
 */

import { isValidContextLimits, normalizeFactoryContextLimits } from '../../src/session/context-limits.js';
import { DEFAULT_MAX_WORKERS, DEFAULT_UAT_EVERY, FACTORY_POOL_ROLES, MAX_FACTORY_WORKERS, MAX_UAT_EVERY, type FactoryContextLimits, type FactoryNode, type FactoryPoolRole, type FactoryToolPools, type RoleEnforcementTable } from '../../src/types/factory.js';
import { normalizeToolPools } from '../../src/session/factory-tool-pools.js';
import type { CreateFactoryParams } from '../../src/session/factory-manager.js';
import { FACTORY_MANAGER_ROLE_ID, type FactoryPatch } from './factory-source.js';

/** The editable fields as the form holds them (numbers arrive as input text). */
export interface FactorySettingsDraft {
  name: string;
  targetBranch: string;
  maxWorkers: number | string;
  pushToRemote: boolean;
  keepWarmManagers: boolean;
  keepWarmWorkers: boolean;
  /** Per role, the tools with their caps as edited (max arrives as input text). An empty list = the spawner picks. */
  toolPools: Record<FactoryPoolRole, Array<{ cliType: string; max: number | string; prompt?: string }>>;
  /** role id → tool → amber/red as typed; both blank = the tool's own limits. */
  contextLimits: Record<string, Record<string, LimitDraft>>;
  /** Plans landed per sequence between UAT rounds, as typed; 0 = off. */
  uatEvery?: number | string;
  uatPrompt?: string;
}

export interface LimitDraft { amber: number | string; red: number | string }

export const CONTEXT_LIMITS_ERROR = 'Red must be above amber, both above 0.';

function limitsDraft(limits?: FactoryContextLimits): FactorySettingsDraft['contextLimits'] {
  return Object.fromEntries(Object.entries(limits ?? {}).map(([role, tools]) => [role, Object.fromEntries(
    Object.entries(tools ?? {}).map(([cli, l]) => [cli, { amber: l?.amber ?? '', red: l?.red ?? '' }]),
  )]));
}

const blank = (v: number | string) => typeof v === 'string' ? v.trim() === '' : !Number.isFinite(v);

/**
 * The limits as sent: blank rows dropped, a half-filled or inverted row is an error. A pool role keeps
 * only the tools still in its pool: a removed or swapped row must not leave a limit nobody can see.
 */
export function limitsFromDraft(
  draft: FactorySettingsDraft['contextLimits'] | undefined,
  pools?: FactorySettingsDraft['toolPools'],
): { limits?: FactoryContextLimits; error?: string } {
  const out: FactoryContextLimits = {};
  for (const [role, tools] of Object.entries(draft ?? {})) {
    const pool = pools && (FACTORY_POOL_ROLES as readonly string[]).includes(role) ? pools[role as FactoryPoolRole] : undefined;
    for (const [cli, row] of Object.entries(tools)) {
      if (pool && !pool.some(r => r.cliType === cli)) continue;
      if (blank(row.amber) && blank(row.red)) continue;
      const limits = { amber: Number(row.amber), red: Number(row.red) };
      if (!isValidContextLimits(limits)) return { error: CONTEXT_LIMITS_ERROR };
      (out[role] ??= {})[cli] = limits;
    }
  }
  return { limits: normalizeFactoryContextLimits(out) };
}

function poolsDraft(pools?: FactoryToolPools): FactorySettingsDraft['toolPools'] {
  return Object.fromEntries(FACTORY_POOL_ROLES.map(role => [role, (pools?.[role] ?? []).map(tool => ({ ...tool }))])) as FactorySettingsDraft['toolPools'];
}

/** The pools as sent: caps parsed, bad rows dropped; undefined when no role has one. */
export function poolsFromDraft(draft: FactorySettingsDraft['toolPools'] | undefined): FactoryToolPools | undefined {
  const parsed = Object.fromEntries(FACTORY_POOL_ROLES.map(role => [role, (draft?.[role] ?? []).map(row => ({
    cliType: row.cliType,
    max: typeof row.max === 'string' ? (row.max.trim() === '' ? NaN : Number(row.max)) : row.max,
    prompt: row.prompt,
  }))]));
  return normalizeToolPools(parsed);
}

export interface FactorySettingsResult {
  /** Only the fields that changed; empty means there is nothing to save. */
  patch: FactoryPatch;
  errors: Partial<Record<keyof FactorySettingsDraft, string>>;
}

export function draftFromFactory(factory: FactoryNode): FactorySettingsDraft {
  return {
    name: factory.name,
    targetBranch: factory.targetBranch,
    maxWorkers: factory.maxWorkers,
    pushToRemote: factory.pushToRemote,
    keepWarmManagers: factory.keepWarmManagers === true,
    keepWarmWorkers: factory.keepWarmWorkers === true,
    toolPools: poolsDraft(factory.toolPools),
    contextLimits: limitsDraft(factory.contextLimits),
    uatEvery: factory.uatEvery ?? DEFAULT_UAT_EVERY,
    uatPrompt: factory.uatPrompt ?? '',
  };
}

/** The fields both forms check: trimmed values, or the error the field shows. */
function checkFields(draft: FactorySettingsDraft): { name: string; targetBranch: string; maxWorkers: number; uatEvery: number | undefined; errors: FactorySettingsResult['errors'] } {
  const errors: FactorySettingsResult['errors'] = {};
  const name = draft.name.trim();
  if (!name) errors.name = 'Name is required.';

  const targetBranch = draft.targetBranch.trim();
  if (!targetBranch) errors.targetBranch = 'Target branch is required.';
  else if (/\s/.test(targetBranch)) errors.targetBranch = 'A branch name cannot contain spaces.';

  const raw = typeof draft.maxWorkers === 'string' ? draft.maxWorkers.trim() : draft.maxWorkers;
  const maxWorkers = typeof raw === 'string' ? (raw === '' ? NaN : Number(raw)) : raw;
  if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > MAX_FACTORY_WORKERS) {
    errors.maxWorkers = `Workers must be a whole number from 1 to ${MAX_FACTORY_WORKERS}.`;
  }
  // Absent from a draft that never showed the field: left as it is.
  const rawUat = typeof draft.uatEvery === 'string' ? draft.uatEvery.trim() : draft.uatEvery;
  const uatEvery = rawUat === undefined ? undefined : typeof rawUat === 'string' ? (rawUat === '' ? NaN : Number(rawUat)) : rawUat;
  if (uatEvery !== undefined && (!Number.isInteger(uatEvery) || uatEvery < 0 || uatEvery > MAX_UAT_EVERY)) {
    errors.uatEvery = `UAT rounds must be a whole number from 0 (off) to ${MAX_UAT_EVERY}.`;
  }
  return { name, targetBranch, maxWorkers, uatEvery, errors };
}

export function buildFactoryPatch(factory: FactoryNode, draft: FactorySettingsDraft): FactorySettingsResult {
  const { name, targetBranch, maxWorkers, uatEvery, errors } = checkFields(draft);
  const patch: FactoryPatch = {};
  if (!errors.uatEvery && uatEvery !== undefined && uatEvery !== (factory.uatEvery ?? DEFAULT_UAT_EVERY)) patch.uatEvery = uatEvery;
  if (draft.uatPrompt !== undefined && draft.uatPrompt.trim() !== (factory.uatPrompt ?? '')) patch.uatPrompt = draft.uatPrompt.trim();
  if (!errors.name && name !== factory.name) patch.name = name;
  if (!errors.targetBranch && targetBranch !== factory.targetBranch) patch.targetBranch = targetBranch;
  if (!errors.maxWorkers && maxWorkers !== factory.maxWorkers) patch.maxWorkers = maxWorkers;
  if (draft.pushToRemote !== factory.pushToRemote) patch.pushToRemote = draft.pushToRemote;
  if (draft.keepWarmManagers !== (factory.keepWarmManagers === true)) patch.keepWarmManagers = draft.keepWarmManagers;
  if (draft.keepWarmWorkers !== (factory.keepWarmWorkers === true)) patch.keepWarmWorkers = draft.keepWarmWorkers;
  // Sent whole when anything changed: an emptied role must reach the backend as cleared.
  const pools = poolsFromDraft(draft.toolPools);
  if (draft.toolPools && JSON.stringify(pools ?? {}) !== JSON.stringify(normalizeToolPools(factory.toolPools) ?? {})) patch.toolPools = pools ?? {};
  const { limits, error } = limitsFromDraft(draft.contextLimits, draft.toolPools);
  if (error) errors.contextLimits = error;
  else if (JSON.stringify(limits ?? {}) !== JSON.stringify(normalizeFactoryContextLimits(factory.contextLimits) ?? {})) patch.contextLimits = limits ?? {};
  return { patch, errors };
}

/** New factory: the settings fields plus the project and the factory manager to start. */
export interface NewFactoryDraft extends FactorySettingsDraft {
  projectId: string;
  /** The factory manager's tool (CLI type id). */
  cliType: string;
  /** Optional: the goal, sent to the factory manager as its first prompt. */
  firstInstruction: string;
}

export interface NewFactoryResult {
  factory: CreateFactoryParams;
  manager: { cliType: string; initialPrompt?: string };
  errors: Partial<Record<keyof NewFactoryDraft, string>>;
}

/** Push starts off: the form turns it on once the project checkout is found to have a remote. */
export function newFactoryDraft(defaults: { projectId: string; targetBranch: string; cliType: string }): NewFactoryDraft {
  return { ...defaults, name: '', maxWorkers: DEFAULT_MAX_WORKERS, pushToRemote: false, keepWarmManagers: true, keepWarmWorkers: false, toolPools: poolsDraft(), contextLimits: {}, uatEvery: DEFAULT_UAT_EVERY, uatPrompt: '', firstInstruction: '' };
}

/** The manager tool to preselect: the first tool that fully enforces the factory manager role, else the first tool. */
export function defaultManagerTool(tools: readonly string[], table: RoleEnforcementTable): string {
  return tools.find(id => table[id]?.roles[FACTORY_MANAGER_ROLE_ID]?.level === 'full') ?? tools[0] ?? '';
}

export function buildFactoryCreate(draft: NewFactoryDraft): NewFactoryResult {
  const { name, targetBranch, maxWorkers, uatEvery, errors } = checkFields(draft);
  const allErrors: NewFactoryResult['errors'] = { ...errors };
  if (!draft.projectId) allErrors.projectId = 'Choose a project.';
  if (!draft.cliType) allErrors.cliType = 'Choose a tool for the factory manager.';
  const { limits, error } = limitsFromDraft(draft.contextLimits, draft.toolPools);
  if (error) allErrors.contextLimits = error;
  const prompt = draft.firstInstruction.trim();
  return {
    factory: { projectId: draft.projectId, name, targetBranch, maxWorkers, pushToRemote: draft.pushToRemote, ...(draft.keepWarmManagers ? { keepWarmManagers: true } : {}), ...(draft.keepWarmWorkers ? { keepWarmWorkers: true } : {}), ...(poolsFromDraft(draft.toolPools) ? { toolPools: poolsFromDraft(draft.toolPools) } : {}), ...(limits ? { contextLimits: limits } : {}), ...(uatEvery !== undefined && uatEvery !== DEFAULT_UAT_EVERY ? { uatEvery } : {}), ...(draft.uatPrompt?.trim() ? { uatPrompt: draft.uatPrompt.trim() } : {}) },
    manager: { cliType: draft.cliType, ...(prompt ? { initialPrompt: prompt } : {}) },
    errors: allErrors,
  };
}
