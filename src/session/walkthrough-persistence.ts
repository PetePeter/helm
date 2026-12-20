import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Walkthrough, WalkthroughStep } from '../types/walkthrough.js';
import { logger } from '../utils/logger.js';
import type { WalkthroughStore } from './walkthrough-manager.js';
import { atomicWriteFileSync, isAnyString, isNumber, isRecord, isString } from './persistence-utils.js';

export function validStep(value: unknown): value is WalkthroughStep {
  return isRecord(value) && isString(value.id) && isNumber(value.index)
    && isAnyString(value.label) && isAnyString(value.path) && isAnyString(value.intent) && isAnyString(value.note)
    && (value.content === undefined || (isRecord(value.content) && isAnyString(value.content.body)
      && (value.content.format === 'md' || value.content.format === 'html')))
    && (value.parentStepId === undefined || isString(value.parentStepId))
    && (value.frameAttachmentId === undefined || isString(value.frameAttachmentId))
    && ['pending', 'pass', 'fail', 'evidence'].some(outcome => value.outcome === outcome);
}

function validRecord(value: unknown): value is Walkthrough {
  return isRecord(value) && isString(value.id) && isString(value.sessionId) && isNumber(value.createdAt)
    && isAnyString(value.title) && isAnyString(value.targetDir)
    && (value.source === 'live' || value.source === 'saved')
    && ['running', 'paused', 'ended'].some(status => value.status === status)
    && ['frame', 'slides', 'sidebar'].some(layout => value.layout === layout)
    && Array.isArray(value.steps) && value.steps.every(validStep);
}

export function createWalkthroughStore(configDir: string): WalkthroughStore {
  const path = join(configDir, 'walkthroughs.json');
  let loadFailed = false;
  return {
    load() {
      try {
        if (!existsSync(path)) return [];
        const records: unknown = JSON.parse(readFileSync(path, 'utf8'));
        if (!Array.isArray(records) || !records.every(validRecord)
          || records.filter(record => record.status !== 'ended').length > 1) {
          throw new Error('Invalid walkthrough records');
        }
        return records;
      } catch (error) {
        // Keep Helm usable without overwriting a potentially active walkthrough.
        loadFailed = true;
        logger.error(`[Walkthrough] Cannot load ${path}: ${error}`);
        return [];
      }
    },
    save(records) {
      if (loadFailed) throw new Error('Walkthrough store could not be loaded');
      atomicWriteFileSync(path, JSON.stringify(records));
    },
  };
}
