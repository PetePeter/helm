import { existsSync, readFileSync } from 'node:fs';
import * as YAML from 'yaml';
import { logger } from '../utils/logger.js';
import type { Factory } from '../types/factory.js';
import { atomicWriteFileSync, isRecord } from './persistence-utils.js';

export function saveFactories(factories: readonly Factory[], filePath: string): void {
  try {
    atomicWriteFileSync(filePath, YAML.stringify({ factories }));
  } catch (err) {
    logger.error(`[Factory] Failed to save: ${err}`);
  }
}

/** Malformed entries drop rather than put a bogus shape on a record that gates spawns. */
export function loadFactories(filePath: string): Factory[] {
  try {
    if (!existsSync(filePath)) return [];
    const parsed = YAML.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed.factories)) return [];
    return parsed.factories.filter(isFactory);
  } catch (err) {
    logger.error(`[Factory] Failed to load: ${err}`);
    return [];
  }
}

function isFactory(value: unknown): value is Factory {
  return isRecord(value)
    && typeof value.id === 'string' && typeof value.projectId === 'string' && typeof value.name === 'string'
    && typeof value.targetBranch === 'string'
    && typeof value.maxWorkers === 'number' && Number.isInteger(value.maxWorkers) && value.maxWorkers >= 1
    && typeof value.pushToRemote === 'boolean'
    && (value.pushUrl === undefined || typeof value.pushUrl === 'string')
    && (value.pending === undefined || isPending(value.pending));
}

function isPending(value: unknown): boolean {
  return isRecord(value) && typeof value.sessionId === 'string' && typeof value.roleId === 'string'
    && typeof value.question === 'string' && typeof value.at === 'number';
}
