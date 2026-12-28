import { existsSync, readFileSync } from 'node:fs';
import * as YAML from 'yaml';
import { logger } from '../utils/logger.js';
import { FACTORY_PUSH_STATES, type Factory } from '../types/factory.js';
import { isFactoryEvent } from './factory-event-log.js';
import { isHuddleRequest } from './huddle-requests.js';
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
    return parsed.factories.map(migrateLegacyPending).map(migrateUnstatedMerges).map(dropBadEntries).filter(isFactory);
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
    && (value.repoPath === undefined || typeof value.repoPath === 'string')
    && (value.paused === undefined || typeof value.paused === 'boolean')
    && (value.asks === undefined || Array.isArray(value.asks))
    && (value.settledAsks === undefined || Array.isArray(value.settledAsks))
    && (value.merges === undefined || Array.isArray(value.merges))
    && (value.events === undefined || Array.isArray(value.events))
    && (value.sequenceIds === undefined || (Array.isArray(value.sequenceIds) && value.sequenceIds.every(id => typeof id === 'string')))
    && (value.keepWarmManagers === undefined || typeof value.keepWarmManagers === 'boolean')
    && (value.keepWarmWorkers === undefined || typeof value.keepWarmWorkers === 'boolean')
    && (value.toolPools === undefined || isRecord(value.toolPools))
    && (value.contextLimits === undefined || isRecord(value.contextLimits))
    && (value.uatEvery === undefined || (typeof value.uatEvery === 'number' && Number.isInteger(value.uatEvery) && value.uatEvery >= 0))
    && (value.uatPrompt === undefined || typeof value.uatPrompt === 'string')
    && (value.uatRounds === undefined || isRecord(value.uatRounds));
}

/** The ask, huddle request, merge and event lists are display state: a malformed entry is dropped with a warning, never the factory with it. */
function dropBadEntries(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const keep = (key: 'asks' | 'settledAsks' | 'huddleRequests' | 'parked' | 'merges' | 'events', valid: (entry: unknown) => boolean): Record<string, unknown> => {
    const list = value[key];
    if (list === undefined) return {};
    const good = Array.isArray(list) ? list.filter(valid) : [];
    const dropped = (Array.isArray(list) ? list.length : 1) - good.length;
    if (dropped) logger.warn(`[Factory] Dropped ${dropped} malformed ${key} entr${dropped === 1 ? 'y' : 'ies'} of factory ${String(value.id)}`);
    return good.length ? { [key]: good } : {};
  };
  const { asks: _asks, settledAsks: _settled, huddleRequests: _huddles, parked: _parked, merges: _merges, events: _events, ...rest } = value;
  return { ...rest, ...keep('asks', isPending), ...keep('settledAsks', isSettled), ...keep('huddleRequests', isHuddleRequest), ...keep('parked', isParkedPlan), ...keep('merges', isMerge), ...keep('events', isFactoryEvent) };
}

function isParkedPlan(value: unknown): boolean {
  return isRecord(value) && typeof value.at === 'number' && ['planId', 'plan', 'branch', 'reason'].every(key => typeof value[key] === 'string');
}

/** Before conflicts were logged, every merge entry was a landed merge and carried no state. */
function migrateUnstatedMerges(value: unknown): unknown {
  if (!isRecord(value) || !Array.isArray(value.merges)) return value;
  return { ...value, merges: value.merges.map(merge => isRecord(merge) && merge.state === undefined ? { ...merge, state: 'merged' } : merge) };
}

/** Before the asks list, a factory held one `pending` question: it becomes the only open ask. */
function migrateLegacyPending(value: unknown): unknown {
  if (!isRecord(value) || value.pending === undefined) return value;
  const { pending, ...rest } = value;
  return isPending(pending) && rest.asks === undefined ? { ...rest, asks: [pending] } : rest;
}

function isSettled(value: unknown): boolean {
  return isPending(value) && isRecord(value) && typeof value.settledAt === 'number' && (value.answer === undefined || typeof value.answer === 'string');
}

function isPending(value: unknown): boolean {
  return isRecord(value) && typeof value.sessionId === 'string' && typeof value.roleId === 'string'
    && typeof value.question === 'string' && typeof value.at === 'number';
}

function isMerge(value: unknown): boolean {
  if (!isRecord(value) || typeof value.from !== 'string' || typeof value.into !== 'string' || typeof value.at !== 'number') return false;
  if (value.planId !== undefined && typeof value.planId !== 'string') return false;
  if (value.state === 'conflict') {
    return Array.isArray(value.files) && value.files.every(file => typeof file === 'string') && value.sha === undefined && value.push === undefined;
  }
  return value.state === 'merged' && typeof value.sha === 'string' && (FACTORY_PUSH_STATES as readonly unknown[]).includes(value.push)
    && (value.error === undefined || typeof value.error === 'string') && value.files === undefined;
}
