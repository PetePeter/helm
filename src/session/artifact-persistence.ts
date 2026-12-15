/**
 * Reader for the LEGACY single-file artifact store (`artifacts.yaml`).
 *
 * Artifacts now live in per-session folders (ArtifactStore). This survives only
 * so the one-time migration can read what an older build wrote; nothing writes
 * the file any more.
 */

import { existsSync, readFileSync } from 'node:fs';
import * as YAML from 'yaml';
import { logger } from '../utils/logger.js';
import type { Artifact, ArtifactVersion } from '../types/artifact.js';
import { isAnyString, isNumber, isRecord, isString } from './persistence-utils.js';

function isArtifactVersion(value: unknown): value is ArtifactVersion {
  if (!isRecord(value)) return false;
  return isNumber(value.version)
    && isAnyString(value.content)
    && isNumber(value.createdAt);
}

function isArtifact(value: unknown): value is Artifact {
  if (!isRecord(value)) return false;
  return isString(value.id)
    && isString(value.sessionId)
    && isAnyString(value.title)
    && (value.kind === 'markdown' || value.kind === 'html' || value.kind === 'compact')
    && Array.isArray(value.versions)
    && value.versions.length > 0        // a versionless artifact would break update()/render
    && value.versions.every(isArtifactVersion)
    && isNumber(value.createdAt)
    && isNumber(value.updatedAt)
    && (value.source === undefined || value.source === 'ai' || value.source === 'manual')
    && (value.intent === undefined || typeof value.intent === 'string');
}

/** A damaged draft costs the user that draft, never the artifact it sits on. */
function withValidDraft(artifact: Artifact): Artifact {
  const draft: unknown = artifact.draft;
  if (draft === undefined) return artifact;
  if (isRecord(draft) && isAnyString(draft.content) && isNumber(draft.updatedAt)) return artifact;
  const { draft: _dropped, ...rest } = artifact;
  return rest;
}

export function sanitizeArtifacts(value: unknown): Record<string, Artifact[]> {
  if (!isRecord(value)) return {};
  const result: Record<string, Artifact[]> = {};
  for (const [sessionId, artifacts] of Object.entries(value)) {
    if (!Array.isArray(artifacts)) continue;
    const valid = artifacts.filter(isArtifact).map(withValidDraft).map(artifact => {
      if (artifact.intent !== undefined && artifact.intent !== 'normal' && artifact.intent !== 'manifesto') {
        return { ...artifact, intent: 'normal' as const };
      }
      return artifact;
    });
    if (valid.length > 0) result[sessionId] = valid;
  }
  return result;
}

export type LegacyArtifactsRead =
  | { status: 'missing' }
  | { status: 'unreadable'; error: string }
  | { status: 'ok'; data: Record<string, Artifact[]>; dropped: number };

function countRaw(value: unknown): number {
  if (!isRecord(value)) return 0;
  return Object.values(value).reduce<number>((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0);
}

function countArtifacts(all: Record<string, Artifact[]>): number {
  return Object.values(all).reduce((sum, list) => sum + list.length, 0);
}

/**
 * Parse the legacy file. A file that exists but cannot be parsed is reported as
 * `unreadable`, never as empty: treating it as empty is how a damaged file
 * would get written over (and its contents lost) by the next save.
 */
export function loadLegacyArtifacts(filePath: string): LegacyArtifactsRead {
  if (!existsSync(filePath)) return { status: 'missing' };
  try {
    const parsed = YAML.parse(readFileSync(filePath, 'utf8')) as unknown;
    const raw = isRecord(parsed) ? parsed.artifacts : undefined;
    const data = sanitizeArtifacts(raw);
    const dropped = countRaw(raw) - countArtifacts(data);
    if (dropped > 0) logger.warn(`[ArtifactMigration] ${dropped} malformed artifact(s) in ${filePath} cannot be migrated`);
    return { status: 'ok', data, dropped };
  } catch (error) {
    logger.error(`Failed to load artifacts: ${error}`);
    return { status: 'unreadable', error: String(error) };
  }
}
