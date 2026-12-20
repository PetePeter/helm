import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_STEP_FRAMES, MAX_INK_COORDINATE, MAX_INK_POINTS, MAX_INK_STROKES } from '../types/walkthrough.js';
import type { InkStroke, Walkthrough, WalkthroughStep } from '../types/walkthrough.js';
import { logger } from '../utils/logger.js';
import type { WalkthroughStore } from './walkthrough-manager.js';
import { WalkthroughFrameStore } from './walkthrough-frame-store.js';
import { atomicWriteFileSync, isAnyString, isNumber, isRecord, isString } from './persistence-utils.js';

export function validStep(value: unknown): value is WalkthroughStep {
  return isRecord(value) && isString(value.id) && isNumber(value.index)
    && isAnyString(value.label) && isAnyString(value.path) && isAnyString(value.intent) && isAnyString(value.note)
    && (value.content === undefined || (isRecord(value.content) && isAnyString(value.content.body)
      && (value.content.format === 'md' || value.content.format === 'html')))
    && (value.frames === undefined || (Array.isArray(value.frames) && value.frames.length <= MAX_STEP_FRAMES
      && value.frames.every(f => isRecord(f) && isString(f.frameId) && (f.label === undefined || isAnyString(f.label)))
      && (value.frames.length ? value.frames.some(f => f.frameId === value.frameAttachmentId) : !value.frameAttachmentId)))
    && (value.captions === undefined || (Array.isArray(value.captions) && value.captions.every(isString)))
    && (value.seeding === undefined || typeof value.seeding === 'boolean')
    && (value.caseMode === undefined || value.caseMode === 'wait' || value.caseMode === 'queue')
    && (value.suggestedMode === undefined || value.suggestedMode === 'wait' || value.suggestedMode === 'queue')
    && (value.parentStepId === undefined || isString(value.parentStepId))
    && (value.frameAttachmentId === undefined || isString(value.frameAttachmentId))
    && ['pending', 'pass', 'fail', 'evidence'].some(outcome => value.outcome === outcome);
}

export function validStroke(value: unknown): value is InkStroke {
  return isRecord(value) && Array.isArray(value.points) && value.points.length > 0 && value.points.length <= MAX_INK_POINTS
    && (value.tool === 'pen' || (value.tool === 'box' && value.points.length === 2))
    && value.points.every(point => isRecord(point) && isNumber(point.x) && isNumber(point.y)
      && point.x >= 0 && point.x <= MAX_INK_COORDINATE && point.y >= 0 && point.y <= MAX_INK_COORDINATE);
}

function validRecord(value: unknown): value is Walkthrough {
  return isRecord(value) && isString(value.id) && isString(value.sessionId) && isNumber(value.createdAt)
    && isAnyString(value.title) && isAnyString(value.targetDir)
    && (value.source === 'live' || value.source === 'saved' || value.source === 'design')
    && ['running', 'paused', 'ended'].some(status => value.status === status)
    && ['frame', 'slides', 'sidebar'].some(layout => value.layout === layout)
    && (value.pendingQuestion === undefined || (isRecord(value.pendingQuestion)
      && isString(value.pendingQuestion.id) && isString(value.pendingQuestion.question)
      && (value.pendingQuestion.stepId === null || isString(value.pendingQuestion.stepId))
      && Array.isArray(value.pendingQuestion.options) && value.pendingQuestion.options.length > 0
      && value.pendingQuestion.options.every(isString)))
    && (value.resumeAfterCases === undefined || typeof value.resumeAfterCases === 'boolean')
    && (value.frozen === undefined || typeof value.frozen === 'boolean')
    && (value.issues === undefined || (Array.isArray(value.issues)
      && value.issues.every(issue => isRecord(issue) && isString(issue.planId) && isString(issue.stepId)
        && (issue.humanId === undefined || isString(issue.humanId)) && issue.status === 'investigating')))
    && (value.annotations === undefined || (Array.isArray(value.annotations)
      && value.annotations.every(a => isRecord(a) && isString(a.stepId) && isString(a.frameAttachmentId)
        && isString(a.color) && Array.isArray(a.strokes) && a.strokes.length <= MAX_INK_STROKES
        && a.strokes.every(validStroke))))
    && (value.interjections === undefined || (Array.isArray(value.interjections)
      && value.interjections.every(item => isRecord(item) && isNumber(item.at) && isString(item.text)
        && (item.delivered === undefined || typeof item.delivered === 'boolean')
        && (item.failed === undefined || typeof item.failed === 'boolean')
        && (item.stepId === null || isString(item.stepId))
        && ((item.kind === 'case' && (item.mode === 'wait' || item.mode === 'queue') && isString(item.caseStepId))
          || (item.kind === 'answer' && isString(item.questionId))
          || item.kind === 'issue' || item.kind === 'comment' || item.kind === 'pause' || item.kind === 'resume'))))
    && Array.isArray(value.steps) && value.steps.every(validStep);
}

export function createWalkthroughStore(configDir: string): WalkthroughStore {
  const path = join(configDir, 'walkthroughs.json');
  let loadFailed = false;
  const frames = new WalkthroughFrameStore(configDir);
  return {
    frames,
    load() {
      try {
        const records: unknown = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
        if (!Array.isArray(records) || !records.every(validRecord)
          || records.filter(record => record.status !== 'ended').length > 1) {
          throw new Error('Invalid walkthrough records');
        }
        // A failed load must never be mistaken for an empty owner list.
        try {
          frames.sweepOrphans(new Set(records.map(record => record.id)));
        } catch (error) {
          logger.error(`[Walkthrough] Frame cleanup failed: ${error}`);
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
