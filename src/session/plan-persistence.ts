import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import * as YAML from 'yaml';
import { logger } from '../utils/logger.js';
import type { DirectoryPlan, PlanDependency, PlanItem, PlanSequence, PlanSessionClaim } from '../types/plan.js';
import { atomicWriteFileSync, isAnyString, isNumber, isRecord, isString } from './persistence-utils.js';

const FILE_VERSION = 1;

function isPlanItem(value: unknown): value is PlanItem {
  if (!isRecord(value)) return false;
  return isString(value.id)
    && isString(value.dirPath)
    && isString(value.title)
    && isAnyString(value.description)
    && isString(value.status)
    && isNumber(value.createdAt)
    && isNumber(value.updatedAt);
}

function isPlanDependency(value: unknown): value is PlanDependency {
  return isRecord(value) && isString(value.fromId) && isString(value.toId);
}

function isPlanSequence(value: unknown): value is PlanSequence {
  return isRecord(value)
    && isString(value.id)
    && isString(value.dirPath)
    && isString(value.title)
    && isNumber(value.order)
    && isNumber(value.createdAt)
    && isNumber(value.updatedAt);
}

// Retire only the old notes field, preserving unknown fields from other versions.
export function withoutSequenceMemory(sequence: PlanSequence): PlanSequence {
  const { sharedMemory: _memory, ...rest } = sequence as PlanSequence & Record<string, unknown>;
  return rest;
}

/** Keep ordered memberships while making the old sessionId field authoritative for the lead. */
export function normalizePlanClaims(item: PlanItem): PlanItem {
  const leadSessionId = isString(item.sessionId) && item.sessionId.length > 0 ? item.sessionId : undefined;
  const saved = Array.isArray(item.sessionClaims)
    ? item.sessionClaims.filter((claim): claim is PlanSessionClaim =>
      isRecord(claim) && isString(claim.sessionId) && claim.sessionId.length > 0 && isNumber(claim.claimedAt))
    : [];
  const unique = saved.filter((claim, index) => saved.findIndex(entry => entry.sessionId === claim.sessionId) === index);
  if (!leadSessionId) {
    const { sessionId: _lead, sessionClaims: _claims, ...rest } = item;
    return rest;
  }

  const lead = unique.find(claim => claim.sessionId === leadSessionId)
    ?? { sessionId: leadSessionId, claimedAt: item.updatedAt };
  return {
    ...item,
    sessionId: leadSessionId,
    sessionClaims: [lead, ...unique.filter(claim => claim.sessionId !== leadSessionId)],
  };
}

function isDirectoryPlan(value: unknown): value is DirectoryPlan {
  if (!isRecord(value)) return false;
  return isString(value.dirPath) && Array.isArray(value.items) && Array.isArray(value.dependencies);
}

export function savePlans(plans: Record<string, DirectoryPlan>, plansFile?: string): void {
  if (!plansFile) return;
  try {
    atomicWriteFileSync(plansFile, YAML.stringify({ plans }));
  } catch (err) {
    logger.error(`Failed to save plans: ${err}`);
  }
}

export function loadPlans(plansFile?: string): Record<string, DirectoryPlan> {
  if (!plansFile) return {};
  const file = plansFile;
  try {
    if (!existsSync(file)) return {};
    const parsed = YAML.parse(readFileSync(file, 'utf8')) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.plans)) return {};
    const result: Record<string, DirectoryPlan> = {};
    for (const [dirPath, plan] of Object.entries(parsed.plans)) {
      if (!isDirectoryPlan(plan)) continue;
      const items = plan.items.filter(isPlanItem).map(withoutRetiredPlanFlags).map(normalizePlanClaims);
      const dependencies = plan.dependencies.filter(isPlanDependency);
      const sequences = Array.isArray(plan.sequences) ? plan.sequences.filter(isPlanSequence).map(withoutSequenceMemory) : undefined;
      result[dirPath] = { ...plan, items, dependencies, ...(sequences ? { sequences } : {}) };
    }
    return result;
  } catch (err) {
    logger.error(`Failed to load plans: ${err}`);
    return {};
  }
}

export function encodeFilename(dirPath: string, planId: string): string {
  return `${encodeURIComponent(dirPath)}@${planId}.json`;
}

export function decodeFilename(filename: string): { dirPath: string; planId: string } {
  const name = basename(filename, '.json');
  const atIdx = name.lastIndexOf('@');
  return {
    dirPath: decodeURIComponent(name.slice(0, atIdx)),
    planId: name.slice(atIdx + 1),
  };
}

/** Returns false only when the write failed, so the caller can retry it. */
export function savePlanFile(item: PlanItem, plansDir?: string): boolean {
  if (!plansDir) return true;
  try {
    const filename = encodeFilename(item.dirPath, item.id);
    atomicWriteFileSync(join(plansDir, filename), JSON.stringify({ ...normalizePlanClaims(item), _fileVersion: FILE_VERSION }, null, 2));
    return true;
  } catch (err) {
    logger.error(`Failed to save plan file ${item.id}: ${err}`);
    return false;
  }
}

/** Retire only the old switches and the old idea link. Preserve fields introduced by other versions. */
export function withoutRetiredPlanFlags(item: PlanItem): PlanItem {
  const { autoImplement: _auto, completionRecap: _recap, sourceIdeaId: _idea, ...rest } = item as PlanItem & Record<string, unknown>;
  return rest;
}

export function loadPlanFile(filename: string, plansDir?: string): PlanItem | null {
  if (!plansDir) return null;
  try {
    const filePath = join(plansDir, filename);
    if (!existsSync(filePath)) return null;
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (!isRecord(raw)) return null;
    const { _fileVersion: _v, ...item } = raw;
    return isPlanItem(item) ? normalizePlanClaims(withoutRetiredPlanFlags(item)) : null;
  } catch (err) {
    logger.error(`Failed to load plan file ${filename}: ${err}`);
    return null;
  }
}

const FULL_PLAN_ID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function deletePlanFile(planId: string, plansDir?: string): boolean {
  if (!plansDir) return false;
  try {
    if (!existsSync(plansDir)) return false;
    const files = readdirSync(plansDir, { withFileTypes: true });
    let deleted = false;
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.json')) continue;
      const filePath = join(plansDir, f.name);
      const { planId: decodedId } = decodeFilename(f.name);
      const matchesFilename = planId === decodedId;

      let matchesContent = false;
      // Old files carry a shortened id, so only their content tells. A full id of another plan settles it.
      if (!matchesFilename && !FULL_PLAN_ID_RE.test(decodedId)) {
        try {
          const raw = JSON.parse(readFileSync(filePath, 'utf8')) as { id?: string };
          matchesContent = raw?.id === planId;
        } catch (err) {
          logger.warn(`Failed to inspect plan file ${f.name} while deleting ${planId}: ${err}`);
        }
      }

      if (matchesFilename || matchesContent) {
        unlinkSync(filePath);
        deleted = true;
      }
    }
    return deleted;
  } catch (err) {
    logger.error(`Failed to delete plan file for ${planId}: ${err}`);
    return false;
  }
}

export function listPlanFiles(plansDir?: string): string[] {
  if (!plansDir) return [];
  try {
    if (!existsSync(plansDir)) return [];
    return readdirSync(plansDir, { withFileTypes: true })
      .filter(f => f.isFile() && f.name.endsWith('.json'))
      .map(f => f.name);
  } catch (err) {
    logger.error(`Failed to list plan files: ${err}`);
    return [];
  }
}

export function saveDependencies(deps: PlanDependency[], depsFile?: string): void {
  if (!depsFile) return;
  try {
    atomicWriteFileSync(depsFile, JSON.stringify({ version: 1, dependencies: deps }, null, 2));
  } catch (err) {
    logger.error(`Failed to save plan dependencies: ${err}`);
  }
}

export function loadDependencies(depsFile?: string): PlanDependency[] {
  if (!depsFile) return [];
  try {
    if (!existsSync(depsFile)) return [];
    const raw = JSON.parse(readFileSync(depsFile, 'utf8')) as unknown;
    if (!isRecord(raw) || !Array.isArray(raw.dependencies)) return [];
    return raw.dependencies.filter(isPlanDependency);
  } catch (err) {
    logger.error(`Failed to load plan dependencies: ${err}`);
    return [];
  }
}

export function cleanupOrphanDependencies(
  validPlanIds: Set<string>,
  depsFile?: string,
): { removed: number; deps: PlanDependency[] } {
  const deps = loadDependencies(depsFile);
  const cleaned = deps.filter(d => validPlanIds.has(d.fromId) && validPlanIds.has(d.toId));
  const removed = deps.length - cleaned.length;
  if (removed > 0) {
    saveDependencies(cleaned, depsFile);
    logger.info(`[Persistence] Cleaned up ${removed} orphan dependency edge(s)`);
  }
  return { removed, deps: cleaned };
}

export function savePlanSequences(sequences: PlanSequence[], sequencesFile?: string): void {
  if (!sequencesFile) return;
  try {
    atomicWriteFileSync(sequencesFile, JSON.stringify({ version: 1, sequences }, null, 2));
  } catch (err) {
    logger.error(`Failed to save plan sequences: ${err}`);
  }
}

export function loadPlanSequences(sequencesFile?: string): PlanSequence[] {
  if (!sequencesFile) return [];
  try {
    if (!existsSync(sequencesFile)) return [];
    const raw = JSON.parse(readFileSync(sequencesFile, 'utf8')) as unknown;
    if (!isRecord(raw) || !Array.isArray(raw.sequences)) return [];
    return raw.sequences.filter(isPlanSequence).map(withoutSequenceMemory);
  } catch (err) {
    logger.error(`Failed to load plan sequences: ${err}`);
    return [];
  }
}
