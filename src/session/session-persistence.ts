import { existsSync, readFileSync, renameSync } from 'node:fs';
import * as YAML from 'yaml';
import { logger } from '../utils/logger.js';
import {
  BUILTIN_SHELL_CLI_TYPE,
  type SessionContextUsageSnapshot,
  type HelperReport,
  type SessionInfo,
  type UserPromptSource,
} from '../types/session.js';
import { atomicWriteFileSync, isNumber, isRecord, isString } from './persistence-utils.js';
import { normalizeProjectPath } from './project-identity.js';
import { hydrateChatBindings, serializeChatBindings } from './chat/chat-bindings.js';
import { isSessionMission } from './mission.js';
import { isSessionEta } from './session-eta.js';
import { isContextUsageSample } from './context-usage-history.js';

export function serializeSession(s: SessionInfo): Record<string, unknown> {
  return {
    id: s.id,
    name: s.name,
    ...(isString(s.userProfileId) ? { userProfileId: s.userProfileId } : {}),
    cliType: s.cliType,
    processId: s.processId,
    ...(s.workingDir ? { workingDir: s.workingDir } : {}),
    ...(s.projectId ? { projectId: s.projectId } : {}),
    ...(s.projectPath ? { projectPath: s.projectPath } : {}),
    ...(s.cliSessionName ? { cliSessionName: s.cliSessionName } : {}),
    ...(isString(s.cliThreadId) ? { cliThreadId: s.cliThreadId } : {}),
    ...(isString(s.cliTranscriptPath) ? { cliTranscriptPath: s.cliTranscriptPath } : {}),
    ...(isContextUsageSnapshot(s.contextUsage) ? { contextUsage: s.contextUsage } : {}),
    ...(s.contextHistory?.length ? { contextHistory: s.contextHistory.filter(isContextUsageSample) } : {}),
    ...(s.currentPlanId ? { currentPlanId: s.currentPlanId } : {}),
    ...(s.pendingPlanCompletionIds?.length
      ? { pendingPlanCompletionIds: [...new Set(s.pendingPlanCompletionIds.filter(isString))] }
      : {}),
    // Generic per-provider chat bindings carry forward any provider key this
    // version does not recognise; retired providers are dropped on load.
    ...((): Record<string, unknown> => {
      const chatBindings = serializeChatBindings(s);
      return chatBindings ? { chatBindings } : {};
    })(),
    ...(s.createdAt != null ? { createdAt: s.createdAt } : {}),
    ...(s.lastActiveAt != null ? { lastActiveAt: s.lastActiveAt } : {}),
    ...(s.createdByPeerId ? { createdByPeerId: s.createdByPeerId } : {}),
    ...(s.createdByMobileDeviceId ? { createdByMobileDeviceId: s.createdByMobileDeviceId } : {}),
    ...(isString(s.reportsTo) ? { reportsTo: s.reportsTo } : {}),
    ...(isString(s.createdBySessionId) ? { createdBySessionId: s.createdBySessionId } : {}),
    ...(isNumber(s.lastPromptAt) ? { lastPromptAt: s.lastPromptAt } : {}),
    ...(isNumber(s.lastUserPromptAt) && isUserPromptSource(s.lastUserPromptSource)
      ? { lastUserPromptAt: s.lastUserPromptAt, lastUserPromptSource: s.lastUserPromptSource }
      : {}),
    ...(s.keepWarm ? { keepWarm: true } : {}),
    // Durable hook-derived stall (G3). Absent = not stalled; omitted key means
    // the same as no stall, so a cleared stall simply drops off disk.
    ...(isHookStall(s.hookStall) ? { hookStall: s.hookStall } : {}),
    // The mission TL;DR and its bar height (docs/mission-statement.md).
    ...(isSessionMission(s.mission) ? { mission: s.mission } : {}),
    ...(isSessionEta(s.eta) ? { eta: s.eta } : {}),
    ...(isNumber(s.missionBarHeight) ? { missionBarHeight: s.missionBarHeight } : {}),
    // System role (docs/voice-operator.md): the operator must survive a restart
    // or a second "Helm" would be spawned next launch.
    ...(s.role === 'operator' ? { role: s.role } : {}),
    ...(isString(s.factoryRoleId) ? { factoryRoleId: s.factoryRoleId } : {}),
    ...(s.roleEnforcement === 'partial' || s.roleEnforcement === 'none' ? { roleEnforcement: s.roleEnforcement } : {}),
    ...(isString(s.helperForFactoryId) ? { helperForFactoryId: s.helperForFactoryId } : {}),
    ...(isHelperReport(s.helperReport) ? { helperReport: s.helperReport } : {}),
    ...(isStringList(s.helperCheckout) ? { helperCheckout: s.helperCheckout } : {}),
    ...(isString(s.factoryId) ? { factoryId: s.factoryId } : {}),
    ...(s.surfaced === true ? { surfaced: true } : {}),
    ...(isString(s.factoryBranch) ? { factoryBranch: s.factoryBranch } : {}),
    ...(isString(s.factoryLeadBranch) ? { factoryLeadBranch: s.factoryLeadBranch } : {}),
    ...(isString(s.factorySequenceId) ? { factorySequenceId: s.factorySequenceId } : {}),
    ...(isString(s.factoryBaseSha) ? { factoryBaseSha: s.factoryBaseSha } : {}),
    ...(isString(s.factoryMergedSha) ? { factoryMergedSha: s.factoryMergedSha } : {}),
    // Always written, both states. The renderer folds this snapshot over its
    // cached session records with a spread merge, so an omitted key means
    // "keep whatever you had" — which would make unlocking invisible.
    locked: Boolean(s.locked),
    // Always written for the same spread-merge reason as locked.
    frozen: Boolean(s.frozen),
    ...(s.hidden === true ? { hidden: true } : {}),
  };
}

function isSessionInfo(value: unknown): value is SessionInfo {
  if (!isRecord(value)) return false;
  return isString(value.id) && isString(value.name) && isString(value.cliType) && isNumber(value.processId);
}

function isHelperReport(value: unknown): value is HelperReport {
  return isRecord(value) && isNumber(value.at) && typeof value.awaitingReply === 'boolean';
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString);
}

/** Type guard for the durable hook-stall record — malformed shapes drop off on load. */
function isHookStall(value: unknown): value is SessionInfo['hookStall'] {
  return isRecord(value) && isNumber(value.at) && isString(value.reason);
}

function isContextUsageSnapshot(value: unknown): value is SessionContextUsageSnapshot {
  return isRecord(value)
    && isNumber(value.tokens) && value.tokens > 0
    && (value.window === undefined || (isNumber(value.window) && value.window > 0))
    && (value.level === undefined || value.level === 'ok' || value.level === 'warn' || value.level === 'hot')
    && (value.measuredAtIso === undefined || isString(value.measuredAtIso))
    && (value.source === undefined || value.source === 'transcript' || value.source === 'api' || value.source === 'statusline');
}

function isUserPromptSource(value: unknown): value is UserPromptSource {
  return value === 'terminal' || value === 'phone' || value === 'chat';
}

/** The session list as it was one save ago; read when the list itself is missing or damaged. */
function sessionsBackupFile(sessionsFile: string): string {
  return `${sessionsFile}.bak`;
}

export function saveSessions(sessions: SessionInfo[], sessionsFile?: string): void {
  if (!sessionsFile) return;
  try {
    // Remote rows are reopened from their peer, and built-in shells have no
    // resumable CLI identity. Neither belongs in the restart session list.
    const persistable = sessions.filter(s => !s.remote && s.cliType !== BUILTIN_SHELL_CLI_TYPE);
    atomicWriteFileSync(sessionsFile, YAML.stringify({ sessions: persistable.map(serializeSession) }), {
      durable: true,
      backupPath: sessionsBackupFile(sessionsFile),
    });
  } catch (err) {
    logger.error(`Failed to save sessions: ${err}`);
  }
}

/** The raw rows, or null when the file holds no session list. Throws when it cannot be read. */
function readSessionRows(file: string): unknown[] | null {
  const text = readFileSync(file, 'utf8');
  try {
    const parsed = YAML.parse(text) as unknown;
    return isRecord(parsed) && Array.isArray(parsed.sessions) ? parsed.sessions : null;
  } catch (err) {
    logger.error(`Failed to parse sessions from ${file}: ${err}`);
    return null;
  }
}

/**
 * Rows from the list, else from its backup. A damaged list is moved aside: the next save would
 * otherwise turn it into the backup and lose the last good copy.
 */
function readSessionRowsOrBackup(sessionsFile: string): { rows: unknown[]; fromBackup: boolean } | null {
  if (existsSync(sessionsFile)) {
    const rows = readSessionRows(sessionsFile);
    if (rows) return { rows, fromBackup: false };
    const aside = `${sessionsFile}.corrupt-${Date.now()}`;
    logger.error(`Session list is damaged, moving it to ${aside}`);
    try {
      renameSync(sessionsFile, aside);
    } catch (err) {
      logger.error(`Failed to move the damaged session list: ${err}`);
    }
  }
  const backup = sessionsBackupFile(sessionsFile);
  if (!existsSync(backup)) return null;
  const rows = readSessionRows(backup);
  if (!rows) return null;
  logger.warn(`Restoring ${rows.length} session(s) from ${backup}`);
  return { rows, fromBackup: true };
}

/** `loaded` is false for a backup too: it can be one save behind, so nothing may be dropped for not being in it. */
export function loadSessionsWithStatus(
  sessionsFile?: string,
  expectedProfileId?: string,
): { sessions: SessionInfo[]; loaded: boolean } {
  if (!sessionsFile) return { sessions: [], loaded: false };
  try {
    const source = readSessionRowsOrBackup(sessionsFile);
    if (!source) return { sessions: [], loaded: false };
    const validRows = source.rows.filter(isSessionInfo);
    const loaded = !source.fromBackup && validRows.length === source.rows.length;
    const sessions = validRows
      .filter(session => session.cliType !== BUILTIN_SHELL_CLI_TYPE)
      .map(session => {
        // Migrated profile-1 sessions predate ownership metadata. A profile
        // runtime drops any row explicitly owned by another profile.
        if (typeof session.userProfileId !== 'string' || !session.userProfileId) {
          session.userProfileId = '1';
        }
        if (session.hidden !== true) delete session.hidden;
        // Normalize workingDir and projectPath on load to ensure consistent casing across platforms
        if (session.workingDir) {
          session.workingDir = normalizeProjectPath(session.workingDir);
        }
        if (session.projectPath) {
          session.projectPath = normalizeProjectPath(session.projectPath);
        }
        // Drop a malformed stall record rather than let a hand-edited file put a
        // bogus shape on SessionInfo (invariant 6: durable fields hydrate validated).
        if (session.hookStall !== undefined && !isHookStall(session.hookStall)) {
          delete session.hookStall;
        }
        if (session.cliThreadId !== undefined && !isString(session.cliThreadId)) {
          delete session.cliThreadId;
        }
        if (session.cliTranscriptPath !== undefined && !isString(session.cliTranscriptPath)) {
          delete session.cliTranscriptPath;
        }
        if (session.contextUsage !== undefined && !isContextUsageSnapshot(session.contextUsage)) {
          delete session.contextUsage;
        }
        // Quota is per account, not per session: QuotaLedger persists it and the
        // tracker re-applies it on start, so a stale per-session copy is never
        // restored, even from a hand-edited file.
        delete session.quotaUsage;
        if (session.contextHistory !== undefined) {
          const samples = Array.isArray(session.contextHistory) ? session.contextHistory.filter(isContextUsageSample) : [];
          if (samples.length) session.contextHistory = samples;
          else delete session.contextHistory;
        }
        if (session.pendingPlanCompletionIds !== undefined) {
          const pending = Array.isArray(session.pendingPlanCompletionIds)
            ? [...new Set(session.pendingPlanCompletionIds.filter(isString))]
            : [];
          if (pending.length) session.pendingPlanCompletionIds = pending;
          else delete session.pendingPlanCompletionIds;
        }
        if (session.mission !== undefined && !isSessionMission(session.mission)) {
          delete session.mission;
        }
        if (session.eta !== undefined && !isSessionEta(session.eta)) {
          delete session.eta;
        }
        if (session.missionBarHeight !== undefined && !isNumber(session.missionBarHeight)) {
          delete session.missionBarHeight;
        }
        if (!isNumber(session.lastUserPromptAt) || !isUserPromptSource(session.lastUserPromptSource)) {
          delete session.lastUserPromptAt;
          delete session.lastUserPromptSource;
        }
        if (session.role !== undefined && session.role !== 'operator') {
          delete session.role;
        }
        if (session.factoryRoleId !== undefined && !isString(session.factoryRoleId)) {
          delete session.factoryRoleId;
        }
        if (session.helperForFactoryId !== undefined && !isString(session.helperForFactoryId)) {
          delete session.helperForFactoryId;
        }
        if (!isHelperReport(session.helperReport)) delete session.helperReport;
        if (!isStringList(session.helperCheckout)) delete session.helperCheckout;
        if (session.factoryId !== undefined && !isString(session.factoryId)) {
          delete session.factoryId;
        }
        if (session.roleEnforcement !== undefined && session.roleEnforcement !== 'partial' && session.roleEnforcement !== 'none') {
          delete session.roleEnforcement;
        }
        if ('loopDriving' in session) {
          delete (session as Record<string, unknown>).loopDriving;
        }
        // Keep-warm used to lapse at keepWarmUntil; it is now on until switched off.
        const legacy = session as unknown as Record<string, unknown>;
        if ('keepWarmUntil' in legacy) {
          if (isNumber(legacy.keepWarmUntil)) session.keepWarm = true;
          delete legacy.keepWarmUntil;
        }
        if (session.keepWarm !== true) delete session.keepWarm;
        // Rehydrate chat bindings, dropping retired-provider fields.
        return hydrateChatBindings(session);
      })
      .filter(session => expectedProfileId === undefined || session.userProfileId === expectedProfileId);
    return { sessions, loaded };
  } catch (err) {
    logger.error(`Failed to load sessions: ${err}`);
    return { sessions: [], loaded: false };
  }
}

export function loadSessions(sessionsFile?: string, expectedProfileId?: string): SessionInfo[] {
  return loadSessionsWithStatus(sessionsFile, expectedProfileId).sessions;
}

export function clearPersistedSessions(sessionsFile?: string): void {
  if (!sessionsFile) return;
  try {
    if (existsSync(sessionsFile)) {
      atomicWriteFileSync(sessionsFile, YAML.stringify({ sessions: [] }));
    }
  } catch (err) {
    logger.error(`Failed to clear persisted sessions: ${err}`);
  }
}
