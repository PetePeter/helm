import { basename } from 'node:path';
import { logger } from '../../utils/logger.js';
import type { HelmControlService } from '../helm-control-service.js';
import type { AuthContext } from './types.js';
import { getMainProcessAdminGuard } from '../../electron/ipc/admin-guard.js';
import type { Artifact } from '../../types/artifact.js';
import type { ArtifactFileResult } from '../../session/artifact-file-import.js';
import type { UserTaskAttachRequest } from '../services/helm-user-task-service.js';
import type { UserTaskChecklistItemInput } from '../../types/user-task.js';
import type { ScheduledTaskFrozenPolicy } from '../../types/scheduled-task.js';
import type { CreateMqttRuleParams } from '../../types/mqtt-trigger.js';
import { ROLE_WRITE_SCOPES, type FactoryContextLimits, type FactoryToolPools } from '../../types/factory.js';
import { isFleetSessionId, parseFleetSessionId } from '../peer/fleet-session-id.js';
import { isProxySessionId } from '../peer/proxy-identity.js';
import { assertFactoryToolAllowed } from '../factory-tool-gate.js';
import { deviceIdFromMobileSessionId, isMobileSessionId } from '../../mobile/mobile-identity.js';
import { parsePlanTask } from '../../session/operator-tasks.js';
import { parseSessionFeedCursor } from '../../session/session-change-feed.js';
import { requireOperatorTask, trackOperatorTask } from '../../session/operator-delegation.js';
import { MCP_TOOLS } from './definitions.js';
import {
  asArtifactKind,
  asArtifactIntent,
  asBoolean,
  asContextBindingTargetType,
  asMdArtifactKind,
  asOptionalArtifactVersion,
  asOptionalByteCount,
  asFiniteNumber,
  asDreamCandidateCount,
  asDreamPercentile,
  asEnum,
  asGraphDepth,
  MEMORY_SORT_FIELDS,
  MEMORY_SORT_ORDERS,
  IDEA_STAGES,
  MEMORY_KINDS,
  asMemoryExportFormat,
  asPlanFilter,
  asPlanStatus,
  asPlanTypeOrNull,
  asPlanSizeOrNull,
  asRecord,
  asString,
  asStringArray,
  asStringValue,
  asTerminalReadMode,
  requireBooleanResult,
  requireResult,
} from './validation.js';
import { MEMORY_EDGE_TYPES, MEMORY_SEARCH_LIMIT, type IdeaStage, type MemoryKind } from '../../types/memory.js';
import { compactNeighbours } from '../../session/memory-graph.js';
import {
  projectContextList,
  projectDirectoryList,
  projectPlanList,
  projectProjectList,
  projectSchedulerList,
  projectSequenceList,
} from './list-projections.js';

/**
 * Reading a memory brings its direct links along: small memories only add up
 * to something when they arrive with their neighbours.
 */
const RECALL_GRAPH_DEPTH = 1;

/**
 * What an artifact write returns to the model: identity, never content. The
 * caller just wrote the body, so echoing it (plus every prior version) back
 * only burns tokens — artifact_get exists for reading.
 */
function artifactReceipt(artifact: Artifact) {
  const { id, title, kind, intent, versions } = artifact;
  return { id, title, kind, version: versions?.at(-1)?.version, intent };
}

/**
 * Tools that accept a plural argument in place of their single one, so a model
 * does N fetches/marks in ONE round trip instead of N (each round trip re-reads
 * the whole context). The batch is a loop over the single-item path, so every
 * validation and side effect stays identical; one bad item never sinks the rest.
 */
const BATCH_ARGS: Record<string, { single: string; plural: string }> = {
  skill_get: { single: 'id', plural: 'ids' },
  memory_get: { single: 'id', plural: 'ids' },
  plan_get: { single: 'uuid', plural: 'ids' },
  session_todo_add: { single: 'text', plural: 'items' },
  session_todo_done: { single: 'id', plural: 'ids' },
  session_read_terminal: { single: 'sessionId', plural: 'sessionIds' },
};

async function callBatched(
  deps: McpToolDispatcherDeps,
  name: string,
  args: Record<string, unknown>,
  authContext: AuthContext,
  { single, plural }: { single: string; plural: string },
): Promise<{ items: unknown[]; errors: Array<{ id: string; error: string }> }> {
  if (args[single] !== undefined) throw new Error(`Pass either ${single} or ${plural} to ${name}, not both`);
  const values = args[plural];
  if (!Array.isArray(values) || values.length === 0 || !values.every((v) => typeof v === 'string')) {
    throw new Error(`${plural} must be a non-empty array of strings`);
  }
  const items: unknown[] = [];
  const errors: Array<{ id: string; error: string }> = [];
  for (const value of values) {
    const { [plural]: _omit, ...rest } = args;
    try {
      items.push(await callMcpTool(deps, name, { ...rest, [single]: value }, authContext));
    } catch (error) {
      errors.push({ id: value, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { items, errors };
}

function artifactFileReceipt(result: ArtifactFileResult) {
  return { ...artifactReceipt(result.artifact), ...(result.attachment ? { attachmentId: result.attachment.id } : {}) };
}

/**
 * Resolve the caller's own session for session-scoped tools (artifacts). The
 * only trustworthy identity is the server-derived authContext.sessionId; throw
 * a clear error when Helm did not inject it.
 */
/** The one rule target an mqtt_rule_* call names, or null when it names none. */
function mqttTargetFromArgs(args: Record<string, unknown>, authContext: AuthContext, tool: string): CreateMqttRuleParams['target'] | null {
  const spawn = args.cliType !== undefined || args.dirPath !== undefined;
  const callerTarget = args.targetSession === 'caller';
  if (args.targetSession !== undefined && !callerTarget) throw new Error('targetSession must be "caller" when provided');
  const given = [callerTarget, args.sessionId !== undefined, spawn].filter(Boolean).length;
  if (given > 1) throw new Error('Give exactly one target: targetSession:"caller", sessionId, or cliType + dirPath');
  if (args.onClose !== undefined && args.onClose !== 'delete' && args.onClose !== 'respawn') throw new Error('onClose must be "delete" or "respawn"');
  if (args.onClose !== undefined && (spawn || given === 0)) throw new Error('onClose applies to a session target only');
  if (given === 0) return null;
  if (spawn) {
    return {
      kind: 'spawn',
      cliType: asString(args.cliType, 'cliType is required for a spawn target'),
      dirPath: asString(args.dirPath, 'dirPath is required for a spawn target'),
      reuse: args.reuse === true,
    };
  }
  return {
    kind: 'session',
    sessionId: callerTarget ? requireCallerSession(authContext, tool) : asString(args.sessionId, 'sessionId is required'),
    ...(args.onClose === 'respawn' ? { onClose: 'respawn' as const } : {}),
  };
}

function mqttOptionalFields(args: Record<string, unknown>): { minIntervalMs?: number; enabled?: boolean } {
  return {
    ...(typeof args.minIntervalMs === 'number' ? { minIntervalMs: args.minIntervalMs } : {}),
    ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
  };
}

function requireCallerSession(authContext: AuthContext, tool: string): string {
  if (!authContext.sessionId) {
    throw new Error(
      `${tool} could not determine your session. Call session_info to get your own ` +
        'sessionId and use the signed session token injected through HELM_MCP_TOKEN at startup.',
    );
  }
  return authContext.sessionId;
}

/**
 * Any session's pad can be read by id or exact name. Writes also reach any
 * session, frozen or locked too — a pad is notes, never input; only the user's
 * Send delivers it — but only from a real Helm session: a phone or fleet proxy
 * identity is not a session, so it may not write someone else's pad.
 * Omitted, the target is the caller's own pad.
 */
function draftTarget(service: HelmControlService, authContext: AuthContext, args: Record<string, unknown>, tool: string): string {
  const caller = requireCallerSession(authContext, tool);
  if (typeof args.sessionId !== 'string' || !args.sessionId.trim()) return caller;
  // lookupSession also matches names: compare ids so a row named "mobile:x" is no pass.
  if (tool !== 'session_draft_get' && service.lookupSession(caller)?.id !== caller) {
    throw new Error(`${tool}: only Helm sessions can write another session's draft.`);
  }
  const target = service.lookupSession(args.sessionId);
  if (!target) throw new Error(`Session not found: ${args.sessionId}`);
  // A draft is a pad the target reads: the factory messaging boundary applies to writing and reading it.
  if (target.id !== caller) service.assertMayDeliver(caller, target.id, { message: true });
  return target.id;
}

/** Each attach item names exactly one source the task will copy. */
function parseUserTaskAttach(value: unknown): UserTaskAttachRequest[] {
  if (!Array.isArray(value)) throw new Error('attach must be an array');
  return value.map((raw) => {
    const item = asRecord(raw);
    const keys = (['artifactId', 'planId', 'filePath'] as const).filter(key => item[key] !== undefined);
    if (keys.length !== 1) throw new Error('each attach item needs exactly one of artifactId, planId or filePath');
    const key = keys[0];
    const ref = asString(item[key], `${key} must be a non-empty string`);
    return { [key]: ref } as UserTaskAttachRequest;
  });
}

/** A string is a new item; an object may name a known item to keep its tick. */
function parseUserTaskChecklist(value: unknown): UserTaskChecklistItemInput[] {
  if (!Array.isArray(value)) throw new Error('checklist must be an array');
  return value.map((raw) => {
    if (typeof raw === 'string') return { text: raw };
    const item = asRecord(raw);
    return {
      text: asStringValue(item.text, 'checklist item text must be a string'),
      ...(item.id === undefined ? {} : { id: asString(item.id, 'checklist item id must not be empty') }),
      ...(item.done === undefined ? {} : { done: asBoolean(item.done, 'checklist item done must be a boolean') }),
    };
  });
}

/** Every todo tool mutates or reads only the server-authenticated caller's list. */
function requireOwnTodo(authContext: AuthContext, args: Record<string, unknown>, tool: string): string {
  const own = requireCallerSession(authContext, tool);
  if (args.sessionId !== undefined && args.sessionId !== own) {
    throw new Error(`${tool} only accesses your own session's todos.`);
  }
  return own;
}

/** ETA tools only ever write the server-authenticated caller's own session. */
function requireOwnEta(authContext: AuthContext, args: Record<string, unknown>, tool: string): string {
  const own = requireCallerSession(authContext, tool);
  if (args.sessionId !== undefined && args.sessionId !== own) {
    throw new Error(`${tool} only ${tool === 'session_eta_set' ? 'sets' : 'clears'} your own session's ETA.`);
  }
  return own;
}

/**
 * Resolve the TARGET session for the session-addressed artifact tools. Unlike
 * the artifact_* family — which trusts the caller's own authContext because the
 * subject is always "mine" — these take the session as an argument, so the
 * argument must name a live session. Unknown collapses to the same
 * `Session not found` shape session_get answers with.
 */
function requireTargetSession(service: HelmControlService, args: Record<string, unknown>): string {
  const ref = asString(args.sessionId, 'sessionId is required');
  if (!service.lookupSession(ref)) throw new Error(`Session not found: ${ref}`);
  return ref;
}

/**
 * A Remote row (`peer_attach`) is a view: its CLI — and so its artifacts — live
 * on the owning peer. Forward the call there under the owner's session id, or
 * return undefined for a local row.
 */
function forwardIfRemoteRow(
  service: HelmControlService,
  sessionId: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<unknown> | undefined {
  const remote = service.lookupSession(sessionId)?.remote;
  return remote ? Promise.resolve(service.peerCall(remote.peerId, tool, { ...args, sessionId: remote.sessionId })) : undefined;
}

/**
 * G5 usage feedback: note that THIS session actually fetched an item. Only
 * identifiable callers count — an anonymous peer fetch correlates with
 * nothing, and a failed fetch (thrown before this point) is not a fetch.
 */
function recordFetched(
  deps: McpToolDispatcherDeps,
  authContext: AuthContext,
  type: 'skill' | 'memory',
  id: string,
): void {
  if (!deps.onItemFetched || !authContext.sessionId) return;
  try {
    deps.onItemFetched(authContext.sessionId, type, id);
  } catch (error) {
    logger.warn(`[MCP] onItemFetched failed for ${type}/${id}: ${String(error)}`);
  }
}

/**
 * Resolve who a session_send_* call is FROM, for the delivery envelope.
 *
 * Three cases, in order:
 *  • FLEET sender — a `fleet:<peerId>:<id>` id names a session on the peer that
 *    called us (the InboundCallGate wrapped it). It is deliberately not a local
 *    session, so the known-session check does not apply; the gate already
 *    vouched for the caller.
 *  • IMPLICIT sender — no explicit id, so the server-derived authContext is
 *    trusted as-is (session-scoped token).
 *  • EXPLICIT LOCAL sender — must match a live local session, else the caller
 *    guessed or constructed the id and the message is refused.
 */
function resolveSenderIdentity(
  listSessions: () => Array<{ id: string; name: string }>,
  args: Record<string, unknown>,
  authContext: AuthContext,
): { senderSessionId: string; senderSessionName: string } {
  // The sender is the session authenticated by the signed token, not what the
  // model typed. Shared-bearer requests cannot supply their own identity.
  const explicitSenderId = typeof args.senderSessionId === 'string' ? args.senderSessionId : undefined;
  if (authContext.sharedBearer) {
    throw new Error('Helm could not identify the sending session — this call needs a signed session token.');
  }
  // Only a call that came in over the peer proxy may name a Fleet reply address as its sender. A local
  // session typing one would otherwise send as an unknown outsider and walk past the factory boundary.
  if (explicitSenderId && isFleetSessionId(explicitSenderId) && isProxySessionId(authContext.sessionId)) {
    return { senderSessionId: explicitSenderId, senderSessionName: authContext.sessionName ?? explicitSenderId };
  }
  if (authContext.sessionId) {
    const senderSessionName = authContext.sessionName
      ?? listSessions().find((s) => s.id === authContext.sessionId)?.name
      ?? authContext.sessionId;
    return { senderSessionId: authContext.sessionId, senderSessionName };
  }
  if (!explicitSenderId) {
    throw new Error('Helm could not identify the sending session — the call carried no session identity.');
  }
  const senderSession = listSessions().find((s) => s.id === explicitSenderId);
  if (!senderSession) {
    throw new Error(`Unknown sender session: senderSessionId "${explicitSenderId}" does not match any active Helm session.`);
  }
  return { senderSessionId: explicitSenderId, senderSessionName: senderSession.name };
}

function isMobileSenderSessionId(id: string): boolean {
  return isMobileSessionId(id) || isMobileSessionId(parseFleetSessionId(id)?.realSessionId);
}

export interface McpToolDispatcherDeps {
  /** Resolved owner profile for this authenticated caller. */
  userProfileId?: string;
  service: HelmControlService;
  setPlanStateWithValidation: (
    id: string,
    status: 'planning' | 'ready' | 'coding' | 'review' | 'blocked',
    stateInfo?: string,
  ) => unknown;
  completePlanWithValidation: (id: string, documentation: string) => unknown;
  /** Optional hook called after plan_get succeeds; used to record a read for the recap gate. */
  onPlanRead?: (planId: string) => void;
  /** G5 usage feedback: a skill/memory was actually FETCHED by this session. */
  onItemFetched?: (sessionId: string, type: 'skill' | 'memory', id: string) => void;
  /** Resolve caller-owned services once, before tool and batch dispatch. */
  resolveForCaller?: (authContext: AuthContext) => McpToolDispatcherDeps;
}

/** Where a text or raw input target lives when it is not on this machine; null when it is local. */
function resolvePeerSendTarget(service: HelmControlService, ref: unknown): { peerId: string; sessionId: string } | null {
  if (typeof ref !== 'string') return null;
  if (isFleetSessionId(ref)) {
    const fleetTarget = parseFleetSessionId(ref);
    if (!fleetTarget) throw new Error(`Malformed fleet session id: "${ref}". Expected fleet:<peerId>:<sessionId>.`);
    return { peerId: fleetTarget.peerId, sessionId: fleetTarget.realSessionId };
  }
  return service.lookupSession(ref)?.remote ?? null;
}

function walkthroughPaths(args: Record<string, unknown>) {
  return [
    args.framePath === undefined ? undefined : asString(args.framePath, 'Invalid framePath'),
    args.contentPath === undefined ? undefined : asString(args.contentPath, 'Invalid contentPath'),
  ] as const;
}

function walkthroughContent(value: unknown) {
  if (value === undefined) return {};
  const content = asRecord(value);
  return {
    content: {
      format: asEnum(content.format, ['md', 'html'] as const, 'content.format'),
      body: asStringValue(content.body, 'content.body must be a string'),
    },
  };
}

export async function callMcpTool(
  deps: McpToolDispatcherDeps,
  name: string,
  args: Record<string, unknown>,
  authContext: AuthContext,
): Promise<unknown> {
  if (!MCP_TOOLS.some(tool => tool.name === name)) throw new Error(`Unknown tool: ${name}`);
  if (deps.resolveForCaller) {
    return callMcpTool(deps.resolveForCaller(authContext), name, args, authContext);
  }
  if (name.startsWith('peer_') || name.startsWith('mobile_') || name === 'helm_restart') {
    if (!deps.userProfileId) throw new Error('Admin only');
    getMainProcessAdminGuard().requireAdmin(deps.userProfileId);
  }
  const { service, setPlanStateWithValidation, completePlanWithValidation } = deps;
  // The factory's seal and a role holder's reach, decided in one place for every tool (a batch re-enters here per item).
  assertFactoryToolAllowed(service, name, args, authContext);

  const batch = BATCH_ARGS[name];
  if (batch && args[batch.plural] !== undefined) {
    return callBatched(deps, name, args, authContext, batch);
  }

    logger.info(`[MCP] callTool: ${name} | session=${authContext.sessionId ?? 'anonymous'} (${authContext.sessionName ?? '-'})`);
    switch (name) {
      case 'plan_list':
        return projectPlanList(service.listPlans(asString(args.dirPath, 'dirPath is required'), asPlanFilter(args.filter)));
      case 'plan_summary':
        return service.plansSummary(asString(args.dirPath, 'dirPath is required'), asPlanFilter(args.filter));
      case 'tool_list':
        return service.listClis();
      case 'tool_get':
        return service.getCli(asString(args.cliType, 'cliType is required'));
      case 'skill_list':
        return service.listSkills({
          ...(typeof args.projectId === 'string' ? { projectId: args.projectId } : {}),
          ...(typeof args.dirPath === 'string' ? { dirPath: args.dirPath } : {}),
        }, authContext);
      case 'skill_get': {
        const type = typeof args.type === 'string' ? args.type : undefined;
        if (type && args.id !== undefined) {
          throw new Error('Pass either id or type to skill_get, not both');
        }
        if (type) {
          const resolved = requireResult(
            service.resolveSkill(type, {
              ...(typeof args.projectId === 'string' ? { projectId: args.projectId } : {}),
              ...(typeof args.dirPath === 'string' ? { dirPath: args.dirPath } : {}),
            }),
            `Skill not found for type: ${type}`,
          );
          recordFetched(deps, authContext, 'skill', resolved.id);
          return resolved;
        }
        const skillId = asString(args.id, 'id is required');
        const skill = requireResult(
          service.getSkill(skillId),
          `Skill not found: ${skillId}`,
        );
        recordFetched(deps, authContext, 'skill', skill.id);
        return skill;
      }
      case 'skill_submit_feedback':
        return service.submitSkillFeedback(
          asString(args.skillId, 'skillId is required'),
          Number(args.stars),
          asString(args.summary, 'summary is required'),
          typeof args.improvement === 'string' ? args.improvement : undefined,
          authContext,
        );
      case 'skill_get_feedback':
        return service.getSkillStats(asString(args.skillId, 'skillId is required'));
      case 'skill_clear_reviews':
        return service.clearSkillReviews(asString(args.skillId, 'skillId is required'));
      case 'skill_create':
        return service.createSkill({
          name: asString(args.name, 'name is required'),
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
          ...(typeof args.body === 'string' ? { body: args.body } : {}),
          ...(typeof args.type === 'string' ? { type: args.type } : {}),
          ...(typeof args.aiAmendable === 'boolean' ? { aiAmendable: args.aiAmendable } : {}),
          ...(typeof args.allProjects === 'boolean' ? { allProjects: args.allProjects } : {}),
          ...(Array.isArray(args.projectIds) ? { projectIds: args.projectIds.filter((item): item is string => typeof item === 'string') } : {}),
        });
      case 'skill_update': {
        const id = asString(args.id, 'id is required');
        const updates: Record<string, unknown> = {};
        for (const field of ['name', 'description', 'body', 'type', 'aiAmendable', 'allProjects', 'projectIds'] as const) {
          if (args[field] !== undefined) updates[field] = args[field];
        }
        if (Array.isArray(updates.projectIds)) {
          updates.projectIds = updates.projectIds.filter((item): item is string => typeof item === 'string');
        }
        return service.updateSkill(id, updates);
      }
      case 'skill_delete':
        return {
          deleted: requireBooleanResult(
            service.deleteSkill(asString(args.id, 'id is required')),
            `Skill not found: ${asString(args.id, 'id is required')}`,
          ),
        };
      case 'skill_activate': {
        const skillId = asString(args.skillId, 'skillId is required');
        const context = typeof args.context === 'string' ? args.context : undefined;
        return requireResult(
          service.activateSkill(skillId, context),
          `Skill not found: ${skillId}`,
        );
      }
      case 'plan_get': {
        const planId = asString(args.uuid, 'uuid is required');
        const plan = requireResult(
          service.getPlan(planId),
          `Plan not found: ${planId}`,
        );
        // Record the read for the completion recap gate (resolves using canonical UUID)
        deps.onPlanRead?.(plan.id);
        return plan;
      }
      case 'plan_get_id':
        return service.getPlanIdMapping(asString(args.humanId, 'humanId is required'));
      case 'plan_create':
        if (args.status !== undefined && args.status !== 'suggested') {
          throw new Error('status must be suggested when supplied');
        }
        const sourceIdeaId = args.sourceIdeaId === undefined
          ? undefined
          : asString(args.sourceIdeaId, 'sourceIdeaId must be a non-empty string');
        return service.createPlan(
          asString(args.dirPath, 'dirPath is required'),
          asString(args.title, 'title is required'),
          asString(args.description, 'description is required'),
          typeof args.type === 'string' ? (args.type as 'bug' | 'feature' | 'research') : undefined,
          typeof args.autoImplement === 'boolean' ? args.autoImplement : undefined,
          args.status === 'suggested' ? 'suggested' : undefined,
          sourceIdeaId,
          typeof args.completionRecap === 'boolean' ? args.completionRecap : undefined,
          args.size === undefined ? undefined : asPlanSizeOrNull(args.size) ?? undefined,
        );
      case 'plan_update':
        return requireResult(
          service.updatePlan(asString(args.uuid, 'uuid is required'), {
            ...(typeof args.title === 'string' ? { title: args.title } : {}),
            ...(typeof args.description === 'string' ? { description: args.description } : {}),
            ...(Object.prototype.hasOwnProperty.call(args, 'type') ? { type: asPlanTypeOrNull(args.type) } : {}),
            ...(Object.prototype.hasOwnProperty.call(args, 'size') ? { size: asPlanSizeOrNull(args.size) } : {}),
            ...(typeof args.autoImplement === 'boolean' ? { autoImplement: args.autoImplement } : {}),
            ...(typeof args.completionRecap === 'boolean' ? { completionRecap: args.completionRecap } : {}),
            ...(Object.prototype.hasOwnProperty.call(args, 'task') ? { task: parsePlanTask(args.task) } : {}),
          }),
          `Plan not found: ${asString(args.uuid, 'uuid is required')}`,
        );
      case 'plan_delete':
        return {
          deleted: requireBooleanResult(
            service.deletePlan(asString(args.uuid, 'uuid is required')),
            `Plan not found: ${asString(args.uuid, 'uuid is required')}`,
          ),
        };
      case 'plan_set_state':
        return setPlanStateWithValidation(
          asString(args.uuid, 'uuid is required'),
          asPlanStatus(args.status),
          typeof args.stateInfo === 'string' ? args.stateInfo : undefined,
        );
      case 'plan_accept_suggestion':
        return service.acceptSuggestedPlan(asString(args.uuid, 'uuid is required'));
      case 'plan_reject_suggestion':
        return service.rejectSuggestedPlan(asString(args.uuid, 'uuid is required'));
      case 'plan_complete':
        return completePlanWithValidation(
          asString(args.uuid, 'uuid is required'),
          asString(args.documentation, 'documentation is required (minimum 10 characters)'),
        );
      case 'plan_context_list':
        return service.listPlanContexts(asString(args.planId, 'planId is required'));
      case 'plan_reopen':
        return requireResult(
          service.reopenPlan(asString(args.uuid, 'uuid is required')),
          `Plan ${asString(args.uuid, 'uuid is required')} could not be reopened — it may not be in done state`,
        );
      case 'plan_nextplan_link':
        service.linkPlans(
          asString(args.fromId, 'fromId is required'),
          asString(args.toId, 'toId is required'),
        );
        return { linked: true };
      case 'plan_nextplan_unlink':
        service.unlinkPlans(
          asString(args.fromId, 'fromId is required'),
          asString(args.toId, 'toId is required'),
        );
        return { unlinked: true };
      case 'sequence_list':
        return projectSequenceList(service.listPlanSequences({
          ...(typeof args.dirPath === 'string' ? { dirPath: args.dirPath } : {}),
          ...(typeof args.planId === 'string' ? { planRef: args.planId } : {}),
        }));
      case 'sequence_get':
        return requireResult(
          service.getPlanSequence(asString(args.id, 'id is required')),
          `Sequence not found: ${asString(args.id, 'id is required')}`,
        );
      case 'sequence_create':
        return service.createPlanSequence({
          dirPath: asString(args.dirPath, 'dirPath is required'),
          title: asString(args.title, 'title is required'),
          ...(typeof args.missionStatement === 'string' ? { missionStatement: args.missionStatement } : {}),
          ...(typeof args.sharedMemory === 'string' ? { sharedMemory: args.sharedMemory } : {}),
        });
      case 'sequence_update':
        return service.updatePlanSequence(
          asString(args.id, 'id is required'),
          {
            ...(typeof args.title === 'string' ? { title: args.title } : {}),
            ...(typeof args.missionStatement === 'string' ? { missionStatement: args.missionStatement } : {}),
            ...(typeof args.sharedMemory === 'string' ? { sharedMemory: args.sharedMemory } : {}),
            ...(typeof args.order === 'number' ? { order: args.order } : {}),
            ...(typeof args.expectedUpdatedAt === 'number' ? { expectedUpdatedAt: args.expectedUpdatedAt } : {}),
          },
        );
      case 'sequence_delete':
        return {
          deleted: requireBooleanResult(
            service.deletePlanSequence(asString(args.id, 'id is required')),
            `Sequence not found: ${asString(args.id, 'id is required')}`,
          ),
        };
      case 'sequence_assign':
        return service.assignPlanSequence(
          asString(args.planId, 'planId is required'),
          args.sequenceId === null ? null : asString(args.sequenceId, 'sequenceId is required or null'),
        );
      case 'plan_cleanup_counts':
        return service.getPlanCleanupCounts(asString(args.dirPath, 'dirPath is required'));
      case 'plan_clear_completed':
        return service.clearCompletedPlans(asString(args.dirPath, 'dirPath is required'));
      case 'sequence_clear_empty':
        return service.clearEmptySequences(asString(args.dirPath, 'dirPath is required'));
      case 'context_clear_unreferenced':
        return service.clearUnreferencedContexts(asString(args.dirPath, 'dirPath is required'));
      case 'context_list':
        return projectContextList(service.listContexts(asString(args.projectId, 'projectId is required')));
      case 'context_create':
        return service.createContext({
          projectId: asString(args.projectId, 'projectId is required'),
          title: asString(args.title, 'title is required'),
          ...(typeof args.type === 'string' ? { type: args.type } : {}),
          ...(args.permission === 'readonly' || args.permission === 'writable' ? { permission: args.permission } : {}),
          ...(typeof args.content === 'string' ? { content: args.content } : {}),
          ...(typeof args.x === 'number' || args.x === null ? { x: args.x as number | null } : {}),
          ...(typeof args.y === 'number' || args.y === null ? { y: args.y as number | null } : {}),
        });
      case 'context_update':
        return service.updateContext(
          asString(args.id, 'id is required'),
          {
            ...(typeof args.title === 'string' ? { title: args.title } : {}),
            ...(typeof args.type === 'string' ? { type: args.type } : {}),
            ...(args.permission === 'readonly' || args.permission === 'writable' ? { permission: args.permission } : {}),
            ...(typeof args.content === 'string' ? { content: args.content } : {}),
            ...(typeof args.x === 'number' || args.x === null ? { x: args.x as number | null } : {}),
            ...(typeof args.y === 'number' || args.y === null ? { y: args.y as number | null } : {}),
          },
          typeof args.expectedUpdatedAt === 'number' ? args.expectedUpdatedAt : undefined,
        );
      case 'context_delete':
        return {
          deleted: requireBooleanResult(
            service.deleteContext(asString(args.id, 'id is required')),
            `Context not found: ${asString(args.id, 'id is required')}`,
          ),
        };
      case 'context_get':
        return requireResult(
          service.getContext(asString(args.id, 'id is required')),
          `Context not found: ${asString(args.id, 'id is required')}`,
        );
      case 'context_set_position':
        return service.setContextPosition(
          asString(args.id, 'id is required'),
          typeof args.x === 'number' || args.x === null ? args.x as number | null : null,
          typeof args.y === 'number' || args.y === null ? args.y as number | null : null,
        );
      case 'context_bind':
        return {
          bound: requireBooleanResult(
            service.bindContext(
              asString(args.id, 'id is required'),
              asContextBindingTargetType(args.targetType),
              asString(args.targetId, 'targetId is required'),
            ),
            `Context could not be bound to ${asString(args.targetId, 'targetId is required')}`,
          ),
        };
      case 'context_unbind':
        return {
          unbound: requireBooleanResult(
            service.unbindContext(
              asString(args.id, 'id is required'),
              asContextBindingTargetType(args.targetType),
              asString(args.targetId, 'targetId is required'),
            ),
            `Context binding not found for ${asString(args.targetId, 'targetId is required')}`,
          ),
        };
      case 'plan_attachment_list':
        return service.listPlanAttachments(asString(args.planId, 'planId is required'));
      case 'plan_attachment_add':
        return service.addPlanAttachment(
          asString(args.planId, 'planId is required'),
          {
            filePath: asString(args.filePath, 'filePath is required'),
            ...(typeof args.contentType === 'string' ? { contentType: args.contentType } : {}),
          },
        );
      case 'plan_attachment_delete':
        return {
          deleted: requireBooleanResult(
            service.deletePlanAttachment(
              asString(args.planId, 'planId is required'),
              asString(args.attachmentId, 'attachmentId is required'),
            ),
            `Attachment not found: ${asString(args.attachmentId, 'attachmentId is required')}`,
          ),
        };
      case 'plan_attachment_get':
        return service.getPlanAttachment(
          asString(args.planId, 'planId is required'),
          asString(args.attachmentId, 'attachmentId is required'),
        );
      case 'directory_list':
        return projectDirectoryList(service.listDirectories());
      case 'project_create':
        return service.createProject(
          asString(args.dirPath, 'dirPath is required'),
          typeof args.name === 'string' ? args.name : undefined,
        );
      case 'project_rename':
        return service.renameProject(
          asString(args.projectId, 'projectId is required'),
          asString(args.name, 'name is required'),
        );
      case 'project_memory_private':
        return service.setProjectMemoryPrivate(
          asString(args.projectId, 'projectId is required'),
          asBoolean(args.private, 'private must be a boolean'),
        );
      case 'project_delete':
        return service.deleteProject(asString(args.projectId, 'projectId is required'));
      case 'project_list':
        return projectProjectList(service.listProjects());
      case 'project_dir_list':
        return service.listProjectDirs(asString(args.projectId, 'projectId is required'));
      case 'project_dir_add':
        return service.addProjectDir(
          asString(args.projectId, 'projectId is required'),
          asString(args.dirPath, 'dirPath is required'),
        );
      case 'project_dir_remove':
        return service.removeProjectDir(
          asString(args.projectId, 'projectId is required'),
          asString(args.dirPath, 'dirPath is required'),
        );
      case 'project_dir_prune_missing':
        return service.pruneMissingProjectDirs(asString(args.projectId, 'projectId is required'));
      case 'session_create': {
        // The operator delegates in one call: the work rides initialPrompt and
        // becomes a tracked task. Both are checked before anything spawns.
        const operatorTask = requireOperatorTask(service, authContext.sessionId, args.task);
        if (operatorTask && !(typeof args.initialPrompt === 'string' && args.initialPrompt.trim())) {
          throw new Error(
            'session_create from the operator needs initialPrompt: the work for the new session. ' +
              'A session opened without it sits idle with nothing to do.',
          );
        }
        // A restricted role on a weaker tool starts anyway, and says so as roleWarning. Only the user
        // (no caller session) starts a role here, so there is no manager chat to post into.
        const result = await service.createSession(authContext.sessionId, {
          cliType: asString(args.cliType, 'cliType is required'),
          dirPath: asString(args.dirPath, 'dirPath is required'),
          // Optional: the phone's spawn form leaves it blank, and an unnamed
          // spawn falls back to the CLI type's display name — the same default
          // the desktop's own spawn uses.
          ...(typeof args.name === 'string' ? { name: args.name } : {}),
          ...(typeof args.runtimeGroupId === 'string' ? { runtimeGroupId: args.runtimeGroupId } : {}),
          ...(typeof args.initialPrompt === 'string' ? { initialPrompt: args.initialPrompt } : {}),
          ...(typeof args.expectsResponse === 'boolean' ? { expectsResponse: args.expectsResponse } : {}),
          ...(args.roleId !== undefined ? { roleId: asString(args.roleId, 'roleId must be a string') } : {}),
          ...(args.factoryId !== undefined ? { factoryId: asString(args.factoryId, 'factoryId must be a string') } : {}),
        });
        return operatorTask ? { ...result, ...trackOperatorTask(service, operatorTask, result.id) } : result;
      }
      case 'session_group_list':
        return service.listSessionGroups();
      case 'session_group_create':
        return service.createSessionGroup(asString(args.name, 'name is required'));
      case 'session_group_add':
        return service.addSessionToGroup(
          asString(args.groupId, 'groupId is required'),
          asString(args.sessionId ?? args.name, 'sessionId or name is required'),
        );
      case 'session_group_remove':
        return service.removeSessionFromGroups(
          asString(args.sessionId ?? args.name, 'sessionId or name is required'),
        );
      case 'session_group_rename':
        return service.renameSessionGroup(
          asString(args.groupId, 'groupId is required'),
          asString(args.name, 'name is required'),
        );
      case 'session_group_close':
        return service.closeSessionGroup(asString(args.groupId, 'groupId is required'));
      case 'session_list': {
        const dirPath = typeof args.dirPath === 'string' ? args.dirPath : undefined;
        const projectId = typeof args.projectId === 'string' ? args.projectId : undefined;
        // `since` present — even unreadable — asks for the delta shape; absent
        // keeps the plain array every existing caller expects.
        // The phone is the user: it sees a closing row (red X); LLMs never do.
        const options = { includeRetiring: isMobileSessionId(authContext.sessionId) };
        return args.since === undefined
          ? service.listSessions(dirPath, projectId, options)
          : service.listSessionChanges(parseSessionFeedCursor(args.epoch, args.since), dirPath, projectId, options);
      }
      case 'recycle_bin_search': {
        const limit = args.limit;
        if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit))) {
          throw new Error('limit must be an integer');
        }
        return service.searchRecycleBin({
          ...(args.query !== undefined ? { query: asString(args.query, 'query must be a string') } : {}),
          ...(args.dirPath !== undefined ? { dirPath: asString(args.dirPath, 'dirPath must be a string') } : {}),
          ...(args.cliType !== undefined ? { cliType: asString(args.cliType, 'cliType must be a string') } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
      }
      case 'recycle_bin_restore':
        return service.restoreRecycleBin({
          id: asString(args.id, 'id is required'),
          ...(args.name !== undefined ? { name: asString(args.name, 'name must be a string') } : {}),
        });
      case 'session_get':
        return requireResult(
          service.getSession(asString(args.sessionId ?? args.name, 'sessionId or name is required')),
          `Session not found: ${asString(args.sessionId ?? args.name, 'sessionId or name is required')}`,
        );
      case 'session_send_text': {
        // A target on another machine is delivered BY that machine: forward the
        // call with the id it knows, and its gate hands the recipient a reply
        // address that routes back here. Two shapes name one:
        //  - `fleet:<peerId>:<id>` — typically the reply address a peer handed us;
        //    checked BEFORE any local lookup, since it resolves to nothing here.
        //  - a Remote row — only a pipe into the peer's PTY; an envelope typed
        //    into it here would carry a sender id the peer cannot answer.
        const { senderSessionId, senderSessionName } = resolveSenderIdentity(
          () => service.listSessions(),
          args,
          authContext,
        );
        const peerTarget = resolvePeerSendTarget(service, args.sessionId);
        if (peerTarget) {
          // A forward leaves the machine, so it is a send out of any factory the sender belongs to.
          service.assertMayDeliver(senderSessionId, asString(args.sessionId, 'sessionId is required'));
          if (typeof args.comfyInputImagePath === 'string') {
            throw new Error('ComfyUI image inputs must target a session running on this desktop');
          }
          return service.peerCall(peerTarget.peerId, 'session_send_text', {
            sessionId: peerTarget.sessionId,
            text: asString(args.text, 'text is required'),
            senderSessionId,
            ...(typeof args.comfyProfileId === 'string' ? { comfyProfileId: args.comfyProfileId } : {}),
            ...(typeof args.comfyImageSizeId === 'string' ? { comfyImageSizeId: args.comfyImageSizeId } : {}),
            ...(typeof args.expectsResponse === 'boolean' ? { expectsResponse: args.expectsResponse } : {}),
          });
        }
        const targetRef = asString(args.sessionId, 'sessionId is required');
        const operatorTask = requireOperatorTask(service, authContext.sessionId, args.task);
        const sent = await service.sendTextToSession(
          targetRef,
          asString(args.text, 'text is required'),
          {
            senderSessionId,
            senderSessionName,
            ...(typeof args.expectsResponse === 'boolean' ? { expectsResponse: args.expectsResponse } : {}),
            ...(typeof args.comfyProfileId === 'string' ? { comfyProfileId: args.comfyProfileId } : {}),
            ...(typeof args.comfyImageSizeId === 'string' ? { comfyImageSizeId: args.comfyImageSizeId } : {}),
            ...(typeof args.comfyInputImagePath === 'string' ? { comfyInputImagePath: args.comfyInputImagePath } : {}),
            ...(Array.isArray(args.comfyInputAttachmentIds) ? { comfyInputAttachmentIds: args.comfyInputAttachmentIds.filter((id): id is string => typeof id === 'string') } : {}),
            ...(isMobileSessionId(authContext.sessionId) || isMobileSenderSessionId(senderSessionId)
              ? { userPromptSource: 'phone' as const }
              : {}),
          },
        );
        const builderId = operatorTask ? service.lookupSession(targetRef)?.id : undefined;
        return operatorTask && builderId ? { ...sent, ...trackOperatorTask(service, operatorTask, builderId) } : sent;
      }
      case 'session_send_input': {
        const { senderSessionId, senderSessionName } = resolveSenderIdentity(
          () => service.listSessions(),
          args,
          authContext,
        );
        const ref = asString(args.sessionId, 'sessionId is required');
        const sequence = asString(args.sequence, 'sequence is required');
        const options = {
          senderSessionId,
          ...(typeof args.impliedSubmit === 'boolean' ? { impliedSubmit: args.impliedSubmit } : {}),
          ...(typeof args.verify === 'boolean' ? { verify: args.verify } : {}),
        };
        const peerTarget = resolvePeerSendTarget(service, ref);
        if (peerTarget) {
          service.assertMayDeliver(senderSessionId, ref);
          return service.peerCall(peerTarget.peerId, 'session_send_input', {
            sessionId: peerTarget.sessionId, sequence, ...options,
          });
        }
        return service.sendInputToSession(ref, sequence, { ...options, senderSessionName });
      }
      case 'session_clear': {
        // Worker-control: clears the TARGET session (sessionId required); sender is for audit only.
        return service.clearSession(asString(args.sessionId, 'sessionId is required'), {
          ...(authContext.sessionId ? { senderSessionId: authContext.sessionId } : {}),
          ...(authContext.sessionName ? { senderSessionName: authContext.sessionName } : {}),
          ...(typeof args.context === 'string' ? { context: args.context } : {}),
        });
      }
      case 'session_compact':
        return service.compactSession(asString(args.sessionId, 'sessionId is required'), {
          ...(typeof args.instruction === 'string' ? { instruction: args.instruction } : {}),
          ...(typeof args.handover === 'string' ? { handover: args.handover } : {}),
          ...(authContext.sessionId ? { senderSessionId: authContext.sessionId } : {}),
        });
      case 'session_quick_compact':
        return service.quickCompactSession(asString(args.sessionId, 'sessionId is required'), {
          ...(authContext.sessionId ? { senderSessionId: authContext.sessionId } : {}),
          ...(authContext.sessionName ? { senderSessionName: authContext.sessionName } : {}),
          ...(typeof args.handover === 'string' ? { handover: args.handover } : {}),
        });
      case 'session_clone':
        return service.cloneSession(asString(args.sessionId, 'sessionId is required'), {
          ...(authContext.sessionId ? { creatorSessionId: authContext.sessionId } : {}),
          ...(typeof args.cliType === 'string' ? { cliType: args.cliType } : {}),
          ...(typeof args.handover === 'string' ? { handover: args.handover } : {}),
        });
      case 'session_switch_cli':
        return service.switchSessionCli(
          asString(args.sessionId, 'sessionId is required'),
          asString(args.cliType, 'cliType is required'),
          {
            ...(authContext.sessionId ? { creatorSessionId: authContext.sessionId } : {}),
            ...(typeof args.handover === 'string' ? { handover: args.handover } : {}),
            ...(typeof args.closeSource === 'boolean' ? { closeSource: args.closeSource } : {}),
          },
        );
      case 'session_export':
        return service.exportSession(asString(args.sessionId, 'sessionId is required'), {
          path: asString(args.path, 'path is required'),
        });
      case 'session_read_terminal':
        return service.readSessionTerminal(
          asString(args.sessionId ?? args.name, 'sessionId or name is required'),
          typeof args.lines === 'number' ? args.lines : undefined,
          asTerminalReadMode(args.mode),
          typeof args.stripBlankLines === 'boolean' ? args.stripBlankLines : undefined,
          authContext.sessionId,
        );
      case 'session_plan_claim':
        return service.claimSessionPlan(
          asString(args.sessionId ?? args.name, 'sessionId or name is required'),
          asString(args.planId, 'planId is required'),
        );
      case 'session_info':
        return service.getSessionInfo(authContext);
      case 'session_set_locked':
        return service.setSessionLocked(
          asString(args.sessionId ?? args.name, 'sessionId or name is required'),
          asBoolean(args.locked, 'locked must be true or false'),
        );
      case 'session_set_frozen':
        return service.setSessionFrozen(
          asString(args.sessionId ?? args.name, 'sessionId or name is required'),
          asBoolean(args.frozen, 'frozen must be true or false'),
        );
      case 'session_set_keep_warm': {
        const target = typeof args.sessionId === 'string' && args.sessionId.trim()
          ? args.sessionId
          : requireCallerSession(authContext, 'session_set_keep_warm');
        return service.setSessionKeepWarm(target, asBoolean(args.on, 'on must be true or false'));
      }
      case 'session_mission_set': {
        // Own session by default — server-derived identity, never a client claim.
        const target = typeof args.sessionId === 'string' && args.sessionId.trim()
          ? args.sessionId
          : requireCallerSession(authContext, 'session_mission_set');
        const mission = service.setSessionMission(target, asStringValue(args.text, 'text is required'));
        if (args.etaMinutes === undefined) return mission;
        // One round trip for the two things a model sets when starting work.
        const eta = service.setSessionEta(requireOwnEta(authContext, args, name), { minutes: args.etaMinutes });
        return { mission, eta };
      }
      case 'session_eta_set':
        return service.setSessionEta(requireOwnEta(authContext, args, name), {
          minutes: args.minutes,
          at: args.at,
          note: args.note,
          rescope: args.rescope,
        });
      case 'session_eta_clear':
        return service.clearSessionEta(requireOwnEta(authContext, args, name));
      case 'user_task_add':
        return service.userTasks().add(authContext, {
          title: asStringValue(args.title, 'title is required'),
          ...(args.body === undefined ? {} : { body: asStringValue(args.body, 'body must be a string') }),
          ...(args.urgent === undefined ? {} : { urgent: asBoolean(args.urgent, 'urgent must be a boolean') }),
          ...(args.projectId === undefined ? {} : { projectId: asStringValue(args.projectId, 'projectId must be a string') }),
          ...(args.checklist === undefined ? {} : { checklist: parseUserTaskChecklist(args.checklist) }),
          ...(args.attach === undefined ? {} : { attach: parseUserTaskAttach(args.attach) }),
        });
      case 'user_task_list':
        return service.userTasks().list({
          includeDone: args.includeDone === true,
          ...(args.projectId === undefined ? {} : { projectId: asStringValue(args.projectId, 'projectId must be a string') }),
        });
      case 'user_task_get':
        return service.userTasks().get(
          asString(args.id, 'id is required'),
          args.attachmentId === undefined ? undefined : asString(args.attachmentId, 'attachmentId must not be empty'),
        );
      case 'user_task_update':
        return service.userTasks().update(asString(args.id, 'id is required'), {
          ...(args.title === undefined ? {} : { title: asStringValue(args.title, 'title must be a string') }),
          ...(args.body === undefined ? {} : { body: asStringValue(args.body, 'body must be a string') }),
          ...(args.urgent === undefined ? {} : { urgent: asBoolean(args.urgent, 'urgent must be a boolean') }),
          ...(args.projectId === undefined ? {} : { projectId: asStringValue(args.projectId, 'projectId must be a string') || null }),
          ...(args.done === undefined ? {} : { done: asBoolean(args.done, 'done must be a boolean') }),
          ...(args.checklist === undefined ? {} : { checklist: parseUserTaskChecklist(args.checklist) }),
        });
      case 'user_task_check':
        return service.userTasks().check(
          asString(args.id, 'id is required'),
          asString(args.itemId, 'itemId is required'),
          args.done === undefined ? true : asBoolean(args.done, 'done must be a boolean'),
        );
      case 'user_task_done':
        return service.userTasks().done(asString(args.id, 'id is required'));
      case 'user_task_delete_done':
        return service.userTasks().deleteDone();
      case 'user_task_delete':
        return service.userTasks().delete(asString(args.id, 'id is required'));
      case 'session_draft_get': {
        const target = draftTarget(service, authContext, args, name);
        return forwardIfRemoteRow(service, target, name, args) ?? service.getSessionDraft(target);
      }
      case 'session_draft_set': {
        const target = draftTarget(service, authContext, args, name);
        return forwardIfRemoteRow(service, target, name, args) ?? service.setSessionDraft(
          target,
          asStringValue(args.text, 'text is required'),
          asFiniteNumber(args.revision, 'revision is required: pass the revision from session_draft_get'),
        );
      }
      case 'session_draft_append': {
        const target = draftTarget(service, authContext, args, name);
        return forwardIfRemoteRow(service, target, name, args) ?? service.appendSessionDraft(
          target,
          asString(args.text, 'text is required'),
        );
      }
      case 'walkthrough_start':
        return service.walkthrough.start({
          sessionId: requireCallerSession(authContext, name),
          title: asString(args.title, 'title is required'),
          source: asEnum(args.source, ['live', 'saved', 'design'], 'source'),
          targetDir: asString(args.targetDir, 'targetDir is required'),
        });
      case 'walkthrough_recap':
        return service.walkthrough.recap(requireCallerSession(authContext, name));
      case 'walkthrough_step':
        return service.walkthrough.step(requireCallerSession(authContext, name), {
          ...walkthroughContent(args.content),
          ...(args.recapOf === undefined ? {} : { recapOf: asString(args.recapOf, 'Invalid recapOf') }),
          label: asString(args.label, 'label is required'),
          ...(args.description === undefined ? {} : { description: asStringValue(args.description, 'Invalid description') }),
          ...(args.path === undefined ? {} : { path: asStringValue(args.path, 'Invalid path') }),
          ...(args.intent === undefined ? {} : { intent: asStringValue(args.intent, 'Invalid intent') }),
        }, ...walkthroughPaths(args));
      case 'walkthrough_step_update':
        if (args.seeding !== undefined && args.seeding !== false) throw new Error('seeding must be false');
        if (args.outcome === undefined && args.seeding === undefined && args.suggestedMode === undefined) {
          throw new Error('Provide outcome, seeding or suggestedMode');
        }
        return service.walkthrough.update(requireCallerSession(authContext, name), asString(args.stepId, 'stepId is required'), {
          ...walkthroughContent(args.content),
          ...(args.seeding === false ? { seeding: false } : {}),
          ...(args.suggestedMode !== undefined ? { suggestedMode: asEnum(args.suggestedMode, ['wait', 'queue'] as const, 'suggestedMode') } : {}),
          ...(args.outcome !== undefined ? { outcome: asEnum(args.outcome, ['pending', 'pass', 'fail', 'evidence'] as const, 'outcome') } : {}),
          ...(args.note !== undefined ? { note: asStringValue(args.note, 'note must be a string') } : {}),
        }, ...walkthroughPaths(args));
      case 'walkthrough_frame_add':
        return service.walkthrough.frameAdd(requireCallerSession(authContext, name), asString(args.stepId, 'stepId is required'),
          asString(args.framePath, 'framePath is required'), args.label === undefined ? undefined : asString(args.label, 'Invalid label'));
      case 'walkthrough_issue_file':
        return service.walkthrough.issueFile(requireCallerSession(authContext, name),
          asString(args.stepId, 'stepId is required'), asString(args.title, 'title is required'),
          asString(args.detail, 'detail is required'), args.frameId === undefined ? undefined : asString(args.frameId, 'Invalid frameId'));
      case 'walkthrough_export':
        if (args.format !== 'markdown') throw new Error('Expected markdown format');
        return service.walkthrough.exportReport(requireCallerSession(authContext, name));
      case 'walkthrough_annotations_get':
        return service.walkthrough.annotationsGet(requireCallerSession(authContext, name), asString(args.stepId, 'stepId is required'));
      case 'walkthrough_wait_input':
        if (args.timeoutMs !== undefined && typeof args.timeoutMs !== 'number') throw new Error('Invalid timeoutMs');
        return service.walkthrough.waitInput(requireCallerSession(authContext, name), args.timeoutMs);
      case 'walkthrough_narrate':
        return service.walkthrough.narrate(requireCallerSession(authContext, name),
          asString(args.text, 'text is required'), args.stepId === undefined ? undefined : asString(args.stepId, 'Invalid stepId'));
      case 'walkthrough_ask':
        return service.walkthrough.ask(requireCallerSession(authContext, name),
          asString(args.question, 'question is required'), asStringArray(args.options, 'options must be strings'));
      case 'walkthrough_follow_user':
        if (typeof args.follow !== 'boolean') throw new Error('follow must be a boolean');
        return service.walkthrough.followUser(requireCallerSession(authContext, name), args.follow);
      case 'walkthrough_get':
        return service.walkthrough.get(args.walkthroughId === undefined ? undefined : asString(args.walkthroughId, 'Invalid walkthroughId'));
      case 'walkthrough_end':
        return service.walkthrough.end(requireCallerSession(authContext, name));
      case 'session_todo_add':
        return service.addSessionTodo(requireOwnTodo(authContext, args, 'session_todo_add'), asStringValue(args.text, 'text is required'));
      case 'session_todo_done':
        return service.completeSessionTodo(requireOwnTodo(authContext, args, 'session_todo_done'), asString(args.id, 'id is required'));
      case 'session_todo_wait':
        return service.setSessionTodoWaiting(
          requireOwnTodo(authContext, args, 'session_todo_wait'),
          asString(args.id, 'id is required'),
          asBoolean(args.waiting, 'waiting must be true or false'),
        );
      case 'session_todo_clear':
        return service.clearSessionTodos(requireOwnTodo(authContext, args, 'session_todo_clear'));
      case 'session_todo_list':
        return service.listSessionTodos(requireOwnTodo(authContext, args, 'session_todo_list'));
      case 'session_rename':
        return service.renameSession(
          asString(args.sessionId ?? args.name, 'sessionId or name is required'),
          asString(args.newName, 'newName is required'),
          authContext.sessionId,
        );
      case 'session_close':
        return service.closeSession(asString(args.sessionId ?? args.name, 'sessionId or name is required'), { force: args.force === true });
      case 'helm_restart': {
        // Server-derived identity: the handover gate keys on the session that
        // is actually asking for the restart, never a client-supplied ref.
        const callerSessionId = requireCallerSession(authContext, 'helm_restart');
        const handoverArtifactId = args.handoverArtifactId === undefined
          ? undefined
          : asString(args.handoverArtifactId, 'handoverArtifactId must be a string');
        return service.restartHelmGated(callerSessionId, handoverArtifactId, args.resume !== false);
      }
      case 'notify_user':
        return service.notifyUser(
          asString(args.sessionId ?? args.name, 'sessionId or name is required'),
          asString(args.title, 'title is required'),
          asString(args.content, 'content is required'),
        );
      case 'ring_user':
        return service.ringUser(
          requireCallerSession(authContext, 'ring_user'),
          asString(args.reason, 'reason is required'),
        );
      case 'call_transfer':
        return service.transferCall(
          requireCallerSession(authContext, 'call_transfer'),
          asString(args.sessionId ?? args.name, 'sessionId or name is required'),
        );
      case 'flash_attention':
        return service.flashAttention(asString(args.sessionId ?? args.name, 'sessionId or name is required'));
      case 'get_app_visibility':
        return service.getAppVisibility();
      case 'chat_send': {
        // This routes to the authenticated caller's own session topic. The only trustworthy
        // identity is the server-derived authContext.sessionId from the signed session token.
        // An explicit args.sessionId UUID
        // is accepted as a fallback for global-token callers, but resolving by NAME is
        // rejected: duplicate session names are ambiguous and silently mis-route the
        // reply to the wrong chat topic (cross-talk).
        const sessionRef = authContext.sessionId ?? (typeof args.sessionId === 'string' ? args.sessionId : undefined);
        if (!sessionRef) {
          throw new Error(
            `${name} could not determine your session. Call session_info to get ` +
              'your own sessionId and pass it as sessionId. Ensure Helm injected the ' +
              'signed session token in HELM_MCP_TOKEN at startup. ' +
              'Resolving by name is not allowed — duplicate session names route replies ' +
              'to the wrong chat topic.',
          );
        }
        const message = asString(args.message, 'message is required');
        const filePath = typeof args.filePath === 'string' ? args.filePath : undefined;
        return service.sendChat(sessionRef, message, filePath);
      }
      case 'scheduler_create': {
        const planIds = (args.planIds as string[] | undefined) ?? [];
        const targetSessionId = args.targetSession === 'caller'
          ? requireCallerSession(authContext, 'scheduler_create')
          : args.targetSessionId as string | undefined;
        if (args.targetSession !== undefined && args.targetSession !== 'caller') {
          throw new Error('targetSession must be "caller" when provided');
        }
        return service.createScheduledTask({
          title: asString(args.title, 'title is required'),
          description: args.description as string | undefined,
          initialPrompt: asString(args.initialPrompt, 'initialPrompt is required'),
          // Direct mode derives the CLI type from the target session, so it is
          // optional here; the manager rejects a spawn task without one.
          cliType: (args.cliType as string | undefined) ?? '',
          dirPath: asString(args.dirPath, 'dirPath is required'),
          scheduledTime: asString(args.scheduledTime, 'scheduledTime is required'),
          scheduleKind: args.scheduleKind as 'once' | 'interval' | 'cron' | undefined,
          intervalMs: typeof args.intervalMs === 'number' ? args.intervalMs : undefined,
          cronExpression: args.cronExpression as string | undefined,
          endDate: args.endDate as string | undefined,
          planIds,
          mode: args.mode as 'spawn' | 'direct' | undefined,
          targetSessionId,
          onFrozen: args.onFrozen as ScheduledTaskFrozenPolicy | undefined,
        }, authContext.sessionId);
      }
      case 'scheduler_list':
        return projectSchedulerList(service.listScheduledTasks());
      case 'scheduler_get':
        return service.getScheduledTask(asString(args.id, 'id is required'));
      case 'scheduler_update': {
        const id = asString(args.id, 'id is required');
        const updates: Record<string, unknown> = { ...args };
        delete updates.id;
        if (updates.targetSession === 'caller') {
          updates.targetSessionId = requireCallerSession(authContext, 'scheduler_update');
        } else if (updates.targetSession !== undefined) {
          throw new Error('targetSession must be "caller" when provided');
        }
        delete updates.targetSession;
        if (typeof updates.planIds === 'undefined') delete updates.planIds;
        return service.updateScheduledTask(id, updates as Parameters<typeof service.updateScheduledTask>[1], authContext.sessionId);
      }
      case 'scheduler_cancel':
        return service.cancelScheduledTask(asString(args.id, 'id is required'));
      case 'scheduler_delete':
        return service.deleteScheduledTask(asString(args.id, 'id is required'));
      case 'role_list':
        return service.listRoles();
      case 'role_get':
        return service.getRole(asString(args.id, 'id is required'));
      case 'role_set':
        return service.setRole(authContext.sessionId, {
          id: asString(args.id, 'id is required'),
          ...(args.name !== undefined ? { name: asString(args.name, 'name must be a string') } : {}),
          ...(args.skills !== undefined ? { skills: asStringArray(args.skills, 'skills must be a list of skill ids') } : {}),
          ...(args.write !== undefined ? { write: asEnum(args.write, ROLE_WRITE_SCOPES, 'write') } : {}),
          ...(args.canSpawn !== undefined ? { canSpawn: asBoolean(args.canSpawn, 'canSpawn must be a boolean') } : {}),
          ...(typeof args.brief === 'string' ? { brief: args.brief } : {}),
          ...(args.mcpAllow !== undefined ? { mcpAllow: asStringArray(args.mcpAllow, 'mcpAllow must be a list of tool names') } : {}),
          ...(args.extraWriteRoots !== undefined ? { extraWriteRoots: asStringArray(args.extraWriteRoots, 'extraWriteRoots must be a list of absolute paths') } : {}),
        });
      case 'factory_create':
        return service.createFactory(authContext.sessionId, {
          projectId: asString(args.projectId, 'projectId is required'),
          name: asString(args.name, 'name is required'),
          targetBranch: asString(args.targetBranch, 'targetBranch is required'),
          ...(args.repoPath !== undefined ? { repoPath: asString(args.repoPath, 'repoPath must be a string') } : {}),
          ...(args.maxWorkers !== undefined ? { maxWorkers: asFiniteNumber(args.maxWorkers, 'maxWorkers must be a number') } : {}),
          ...(args.pushToRemote !== undefined ? { pushToRemote: asBoolean(args.pushToRemote, 'pushToRemote must be a boolean') } : {}),
          ...(args.keepWarmManagers !== undefined ? { keepWarmManagers: asBoolean(args.keepWarmManagers, 'keepWarmManagers must be a boolean') } : {}),
          ...(args.keepWarmWorkers !== undefined ? { keepWarmWorkers: asBoolean(args.keepWarmWorkers, 'keepWarmWorkers must be a boolean') } : {}),
          ...(args.uatEvery !== undefined ? { uatEvery: asFiniteNumber(args.uatEvery, 'uatEvery must be a number') } : {}),
          ...(args.uatPrompt !== undefined ? { uatPrompt: asString(args.uatPrompt, 'uatPrompt must be a string') } : {}),
          ...(args.contextLimits !== undefined ? { contextLimits: asRecord(args.contextLimits) as FactoryContextLimits } : {}),
        });
      case 'factory_list':
        return service.listFactories(typeof args.projectId === 'string' ? args.projectId : undefined);
      case 'factory_get':
        return service.getFactory(asString(args.factoryId, 'factoryId is required'));
      case 'factory_update':
        return service.updateFactory(authContext.sessionId, asString(args.factoryId, 'factoryId is required'), {
          ...(args.name !== undefined ? { name: asString(args.name, 'name must be a string') } : {}),
          ...(args.targetBranch !== undefined ? { targetBranch: asString(args.targetBranch, 'targetBranch must be a string') } : {}),
          ...(args.maxWorkers !== undefined ? { maxWorkers: asFiniteNumber(args.maxWorkers, 'maxWorkers must be a number') } : {}),
          ...(args.pushToRemote !== undefined ? { pushToRemote: asBoolean(args.pushToRemote, 'pushToRemote must be a boolean') } : {}),
          ...(args.keepWarmManagers !== undefined ? { keepWarmManagers: asBoolean(args.keepWarmManagers, 'keepWarmManagers must be a boolean') } : {}),
          ...(args.keepWarmWorkers !== undefined ? { keepWarmWorkers: asBoolean(args.keepWarmWorkers, 'keepWarmWorkers must be a boolean') } : {}),
          ...(args.toolPools !== undefined ? { toolPools: asRecord(args.toolPools) as FactoryToolPools } : {}),
          ...(args.uatEvery !== undefined ? { uatEvery: asFiniteNumber(args.uatEvery, 'uatEvery must be a number') } : {}),
          ...(args.uatPrompt !== undefined ? { uatPrompt: asString(args.uatPrompt, 'uatPrompt must be a string') } : {}),
          ...(args.contextLimits !== undefined ? { contextLimits: asRecord(args.contextLimits) as FactoryContextLimits } : {}),
        });
      case 'factory_delete':
        return service.deleteFactory(authContext.sessionId, asString(args.factoryId, 'factoryId is required'));
      case 'factory_close_check':
        return service.factoryCloseCheck(asString(args.factoryId, 'factoryId is required'), typeof args.sequenceId === 'string' ? args.sequenceId : undefined);
      case 'factory_spawn':
        return service.factorySpawn(requireCallerSession(authContext, 'factory_spawn'), {
          ...(args.stallReason !== undefined ? { stallReason: asString(args.stallReason, 'stallReason must be a string') } : {}),
          ...(args.factoryId !== undefined ? { factoryId: asString(args.factoryId, 'factoryId must be a string') } : {}),
          ...(args.planId !== undefined ? { planId: asString(args.planId, 'planId must be a string') } : {}),
          ...(args.sequence !== undefined ? { sequence: asString(args.sequence, 'sequence must be a string') } : {}),
          roleId: asString(args.roleId, 'roleId is required'),
          ...(args.cliTypeId !== undefined ? { cliTypeId: asString(args.cliTypeId, 'cliTypeId must be a string') } : {}),
          ...(args.name !== undefined ? { name: asString(args.name, 'name must be a string') } : {}),
          ...(args.prompt !== undefined ? { prompt: asString(args.prompt, 'prompt must be a string') } : {}),
          ...(args.reviewOf !== undefined ? { reviewOf: asString(args.reviewOf, 'reviewOf must be a string') } : {}),
          ...(args.uatRound !== undefined ? { uatRound: asBoolean(args.uatRound, 'uatRound must be a boolean') } : {}),
        });
      case 'factory_status':
        return service.factoryStatus({
          ...(typeof args.projectId === 'string' ? { projectId: args.projectId } : {}),
          ...(typeof args.factoryId === 'string' ? { factoryId: args.factoryId } : {}),
        });
      case 'factory_summary':
        return service.factorySummary();
      case 'factory_ask':
        return service.factoryAsk(authContext.sessionId, {
          question: asString(args.question, 'question is required'),
          why: asString(args.why, 'why is required'),
          ...(args.options !== undefined ? { options: asStringArray(args.options, 'options must be a list of strings') } : {}),
        });
      case 'factory_add_sequence':
        return service.factoryAddSequence(authContext.sessionId, asString(args.factoryId, 'factoryId is required'), asString(args.sequenceId, 'sequenceId is required'));
      case 'factory_remove_sequence':
        return service.factoryRemoveSequence(authContext.sessionId, asString(args.factoryId, 'factoryId is required'), asString(args.sequenceId, 'sequenceId is required'));
      case 'factory_commit':
        return service.factoryCommit(authContext.sessionId, asString(args.message, 'message must be a string'));
      case 'factory_sync':
        return service.factorySync(requireCallerSession(authContext, 'factory_sync'), args.sessionId !== undefined ? asString(args.sessionId, 'sessionId must be a string') : undefined);
      case 'factory_settle':
        return service.factorySettle(authContext.sessionId, args.answer !== undefined ? asString(args.answer, 'answer must be a string') : undefined);
      case 'factory_set_paused':
        return service.setFactoryPaused(authContext.sessionId, asString(args.factoryId, 'factoryId is required'), asBoolean(args.paused, 'paused must be a boolean'));
      case 'factory_attach':
        return service.factoryAttach(authContext.sessionId, asString(args.sessionId, 'sessionId is required'), asString(args.factoryId, 'factoryId is required'));
      case 'factory_merge':
        return service.factoryMerge(
          requireCallerSession(authContext, 'factory_merge'),
          asString(args.sessionId ?? args.name, 'sessionId is required'),
          typeof args.handover === 'string' ? args.handover : undefined,
        );
      case 'factory_push':
        return service.factoryPush(requireCallerSession(authContext, 'factory_push'));
      case 'factory_cleanup':
        // The user (no session) or the parent; the service decides which.
        return service.factoryCleanup(authContext.sessionId, asString(args.sessionId ?? args.name, 'sessionId is required'));
      case 'factory_reconcile':
        // The user (no session) or the factory's manager; the service decides which.
        return service.factoryReconcile(authContext.sessionId, asString(args.factoryId, 'factoryId is required'));
      case 'mqtt_rule_create': {
        const target = mqttTargetFromArgs(args, authContext, 'mqtt_rule_create');
        if (!target) throw new Error('Give exactly one target: targetSession:"caller", sessionId, or cliType + dirPath');
        return service.createMqttRule({
          name: asString(args.name, 'name is required'),
          topic: asString(args.topic, 'topic is required'),
          prompt: asString(args.prompt, 'prompt is required'),
          target,
          ...mqttOptionalFields(args),
        }, authContext.sessionId);
      }
      case 'mqtt_rule_update': {
        const target = mqttTargetFromArgs(args, authContext, 'mqtt_rule_update');
        return service.updateMqttRule(asString(args.id, 'id is required'), {
          ...(typeof args.name === 'string' ? { name: args.name } : {}),
          ...(typeof args.topic === 'string' ? { topic: args.topic } : {}),
          ...(typeof args.prompt === 'string' ? { prompt: args.prompt } : {}),
          ...(target ? { target } : {}),
          ...mqttOptionalFields(args),
        }, authContext.sessionId);
      }
      case 'mqtt_rule_get': {
        const id = asString(args.id, 'id is required');
        const rule = service.getMqttRule(id);
        if (!rule) throw new Error(`MQTT rule not found: ${id}`);
        return rule;
      }
      case 'mqtt_rule_list': {
        if (args.targetSession !== undefined && args.targetSession !== 'caller') throw new Error('targetSession must be "caller" when provided');
        const sessionId = args.targetSession === 'caller'
          ? requireCallerSession(authContext, 'mqtt_rule_list')
          : typeof args.sessionId === 'string' ? args.sessionId : undefined;
        return service.listMqttRules(sessionId);
      }
      case 'mqtt_rule_delete':
        return service.deleteMqttRule(asString(args.id, 'id is required'));
      case 'mqtt_discover':
        return service.discoverMqttTopics({
          ...(typeof args.filter === 'string' ? { filter: args.filter } : {}),
          ...(typeof args.durationMs === 'number' ? { durationMs: args.durationMs } : {}),
        });
      case 'artifact_create': {
        const sessionId = requireCallerSession(authContext, 'artifact_create');
        if (args.filePath !== undefined) {
          if (args.content !== undefined) throw new Error('Provide either content or filePath, not both');
          return artifactFileReceipt(service.createArtifactFromFile(
            sessionId,
            asString(args.filePath, 'filePath is required'),
            args.title === undefined ? undefined : asString(args.title, 'title must not be empty'),
            args.contentType === undefined ? undefined : asString(args.contentType, 'contentType must not be empty'),
            args.intent === undefined ? undefined : asArtifactIntent(args.intent),
          ));
        }
        return artifactReceipt(service.createArtifact(
          sessionId,
          asString(args.title, 'title is required'),
          asArtifactKind(args.kind),
          asString(args.content, 'content is required'),
          args.intent === undefined ? undefined : asArtifactIntent(args.intent),
        ));
      }
      case 'artifact_update': {
        const sessionId = requireCallerSession(authContext, 'artifact_update');
        if (args.filePath !== undefined) {
          if (args.content !== undefined) throw new Error('Provide either content or filePath, not both');
          return artifactFileReceipt(service.updateArtifactFromFile(
            sessionId,
            asString(args.id, 'id is required'),
            asString(args.filePath, 'filePath is required'),
            args.contentType === undefined ? undefined : asString(args.contentType, 'contentType must not be empty'),
            args.intent === undefined ? undefined : asArtifactIntent(args.intent),
          ));
        }
        return artifactReceipt(service.updateArtifact(
          sessionId,
          asString(args.id, 'id is required'),
          asString(args.content, 'content is required'),
          undefined,
          args.intent === undefined ? undefined : asArtifactIntent(args.intent),
        ));
      }
      case 'artifact_set_intent': {
        const sessionId = requireCallerSession(authContext, 'artifact_set_intent');
        return service.setArtifactIntent(
          sessionId,
          asString(args.id, 'id is required'),
          asArtifactIntent(args.intent),
        );
      }
      case 'artifact_show': {
        const sessionId = requireCallerSession(authContext, 'artifact_show');
        return service.showArtifact(sessionId, asString(args.id, 'id is required'));
      }
      case 'artifact_list': {
        const sessionId = requireCallerSession(authContext, 'artifact_list');
        return service.listArtifacts(sessionId);
      }
      case 'artifact_get': {
        const sessionId = requireCallerSession(authContext, 'artifact_get');
        const asFile = args.asFile === undefined ? false : asBoolean(args.asFile, 'asFile must be a boolean');
        const attachmentId = args.attachmentId === undefined
          ? undefined
          : asString(args.attachmentId, 'attachmentId must not be empty');
        return service.getArtifact(
          sessionId,
          asString(args.id, 'id is required'),
          typeof args.version === 'number' ? args.version : undefined,
          { asFile, ...(attachmentId ? { attachmentId } : {}) },
        );
      }
      // Session-ADDRESSED artifact tools: the subject arrives as an argument, so
      // a phone (or any external client) can aim at a session other than its
      // own proxy identity. Ownership of the artifact WITHIN the named session
      // is still enforced by the service (cross-session ids answer not-found).
      case 'session_artifact_list': {
        const target = requireTargetSession(service, args);
        return forwardIfRemoteRow(service, target, name, args) ?? service.listArtifacts(target);
      }
      case 'session_artifact_get': {
        const target = requireTargetSession(service, args);
        return forwardIfRemoteRow(service, target, name, args) ?? service.readArtifact(
          target,
          asString(args.artifactId, 'artifactId is required'),
          asOptionalArtifactVersion(args.version),
        );
      }
      case 'session_artifact_create': {
        const target = requireTargetSession(service, args);
        return artifactReceipt(service.createArtifact(
          target,
          asString(args.title, 'title is required'),
          asMdArtifactKind(args.kind),
          asString(args.content, 'content is required'),
          args.intent === undefined ? undefined : asArtifactIntent(args.intent),
        ));
      }
      case 'session_artifact_update': {
        const target = requireTargetSession(service, args);
        return artifactReceipt(service.updateArtifact(
          target,
          asString(args.artifactId, 'artifactId is required'),
          args.content === undefined ? undefined : asStringValue(args.content, 'content must be a string'),
          args.title === undefined ? undefined : asStringValue(args.title, 'title must be a string'),
          args.intent === undefined ? undefined : asArtifactIntent(args.intent),
        ));
      }
      case 'session_artifact_set_intent': {
        const target = requireTargetSession(service, args);
        return service.setArtifactIntent(
          target,
          asString(args.artifactId, 'artifactId is required'),
          asArtifactIntent(args.intent),
        );
      }
      case 'session_artifact_download': {
        const target = requireTargetSession(service, args);
        const attachmentId = args.attachmentId === undefined
          ? undefined
          : asString(args.attachmentId, 'attachmentId must not be empty');
        const offset = asOptionalByteCount(args.offset, 'offset', 0);
        const length = asOptionalByteCount(args.length, 'length', 1);
        if (attachmentId === undefined && (offset !== undefined || length !== undefined)) {
          // Artifact bodies are versioned text with their own inline cap; only
          // attachments are stored as files a window can be read from.
          throw new Error('offset and length apply to an attachmentId download');
        }
        const artifactId = asString(args.artifactId, 'artifactId is required');
        const requestedVersion = asOptionalArtifactVersion(args.version);
        const window = attachmentId
          ? {
              attachmentId,
              ...(offset !== undefined ? { offset } : {}),
              ...(length !== undefined ? { length } : {}),
            }
          : undefined;
        // A paired phone takes the body as RAW BYTES: its reply rides the binary
        // `blob` record, so base64 would cost a third of the wire for nothing.
        // Every other caller — the local MCP contract — keeps the base64 JSON
        // envelope unchanged. Same reader underneath; only the encoding differs.
        return isMobileSessionId(authContext.sessionId)
          ? service.downloadArtifactBinary(target, artifactId, requestedVersion, window)
          : service.downloadArtifact(target, artifactId, requestedVersion, window);
      }
      case 'session_artifact_delete': {
        const target = requireTargetSession(service, args);
        return service.deleteArtifact(target, asString(args.artifactId, 'artifactId is required'));
      }
      case 'session_artifact_attachment_delete': {
        const target = requireTargetSession(service, args);
        return service.deleteArtifactAttachment(
          target,
          asString(args.artifactId, 'artifactId is required'),
          asString(args.attachmentId, 'attachmentId is required'),
        );
      }
      // The UPLOAD half of the attachment surface (protocol 4). Slots are bound
      // to the paired device that opened them — the synthetic proxy identity is
      // one-to-one with that device, so it is resolved HERE and no local caller
      // can open one. The bytes themselves ride binary blob records to the
      // upload service; the commit below is what makes the file exist.
      case 'session_artifact_attachment_add': {
        const target = requireTargetSession(service, args);
        const deviceId = deviceIdFromMobileSessionId(authContext.sessionId);
        if (deviceId === undefined) {
          throw new Error('session_artifact_attachment_add is the paired-phone upload surface');
        }
        const sizeBytes = asOptionalByteCount(args.sizeBytes, 'sizeBytes', 0);
        if (sizeBytes === undefined) {
          throw new Error('sizeBytes is required');
        }
        return service.openArtifactAttachmentUpload(target, deviceId, {
          artifactId: asString(args.artifactId, 'artifactId is required'),
          filename: asString(args.filename, 'filename is required'),
          ...(args.contentType !== undefined
            ? { contentType: asString(args.contentType, 'contentType must not be empty') }
            : {}),
          sizeBytes,
          sha256: asString(args.sha256, 'sha256 is required'),
        });
      }
      case 'session_artifact_attachment_commit': {
        const deviceId = deviceIdFromMobileSessionId(authContext.sessionId);
        if (deviceId === undefined) {
          throw new Error('session_artifact_attachment_commit is the paired-phone upload surface');
        }
        return service.commitArtifactAttachmentUpload(
          authContext.sessionId!,
          deviceId,
          asString(args.uploadId, 'uploadId is required'),
        );
      }
      // Share-to-Helm: the same upload slots, landing as a file in the Helm
      // inbox plus a draft on the named session instead of an attachment.
      case 'session_share_file_add': {
        const target = requireTargetSession(service, args);
        const deviceId = deviceIdFromMobileSessionId(authContext.sessionId);
        if (deviceId === undefined) {
          throw new Error('session_share_file_add is the paired-phone upload surface');
        }
        const sizeBytes = asOptionalByteCount(args.sizeBytes, 'sizeBytes', 0);
        if (sizeBytes === undefined) {
          throw new Error('sizeBytes is required');
        }
        return service.openShareUpload(target, deviceId, {
          filename: asString(args.filename, 'filename is required'),
          ...(args.contentType !== undefined
            ? { contentType: asString(args.contentType, 'contentType must not be empty') }
            : {}),
          sizeBytes,
          sha256: asString(args.sha256, 'sha256 is required'),
        });
      }
      case 'session_share_file_commit': {
        const deviceId = deviceIdFromMobileSessionId(authContext.sessionId);
        if (deviceId === undefined) {
          throw new Error('session_share_file_commit is the paired-phone upload surface');
        }
        const uploadId = asString(args.uploadId, 'uploadId is required');
        const { receipt, delivered } = service.commitShareUpload(deviceId, uploadId);
        // `draft: false` is a chat attachment: the phone's own message carries the path.
        if (args.draft !== false && !delivered) {
          const { senderSessionId, senderSessionName } = resolveSenderIdentity(() => service.listSessions(), args, authContext);
          await service.sendTextToSession(receipt.sessionId, `Attached: ${basename(receipt.path)} at ${receipt.path}`, {
            senderSessionId,
            senderSessionName,
            userPromptSource: 'phone',
          });
          service.markShareUploadDelivered(deviceId, uploadId);
        }
        return receipt;
      }
      case 'session_share_file_cancel': {
        const deviceId = deviceIdFromMobileSessionId(authContext.sessionId);
        if (deviceId === undefined) {
          throw new Error('session_share_file_cancel is the paired-phone upload surface');
        }
        return service.cancelShareUpload(deviceId, asString(args.uploadId, 'uploadId is required'));
      }
      case 'memory_list': {
        const sessionId = requireCallerSession(authContext, 'memory_list');
        return service.listMemorySummaries(sessionId, {
          ...(args.sortBy !== undefined
            ? { sortBy: asEnum(args.sortBy, MEMORY_SORT_FIELDS, 'sortBy') }
            : {}),
          ...(args.order !== undefined
            ? { order: asEnum(args.order, MEMORY_SORT_ORDERS, 'order') }
            : {}),
          ...(args.kind !== undefined ? { kind: asEnum(args.kind, MEMORY_KINDS, 'kind') } : {}),
        });
      }
      case 'memory_dream': {
        const sessionId = requireCallerSession(authContext, 'memory_dream');
        return service.dreamMemories(sessionId, {
          ...(args.percentile !== undefined ? { percentile: asDreamPercentile(args.percentile) } : {}),
          ...(args.minCandidates !== undefined ? { minCandidates: asDreamCandidateCount(args.minCandidates, 'minCandidates') } : {}),
          ...(args.maxCandidates !== undefined ? { maxCandidates: asDreamCandidateCount(args.maxCandidates, 'maxCandidates') } : {}),
        });
      }
      case 'memory_set_dormant': {
        const sessionId = requireCallerSession(authContext, 'memory_set_dormant');
        return requireBooleanResult(
          service.setMemoryDormant(
            sessionId,
            asString(args.id, 'id is required'),
            asBoolean(args.dormant, 'dormant must be a boolean'),
          ),
          `Memory not found: ${String(args.id)}`,
        );
      }
      case 'memory_get': {
        const sessionId = requireCallerSession(authContext, 'memory_get');
        const memoryId = asString(args.id, 'id is required');
        const traversal = requireResult(
          service.getMemory(sessionId, memoryId, asGraphDepth(args.graphDepth, RECALL_GRAPH_DEPTH)),
          `Memory not found: ${memoryId}`,
        );
        recordFetched(deps, authContext, 'memory', memoryId);
        return compactNeighbours(traversal);
      }
      case 'memory_create': {
        const sessionId = requireCallerSession(authContext, 'memory_create');
        return service.createLinkableMemory(sessionId, {
          tldr: asString(args.tldr, 'tldr is required'),
          content: asStringValue(args.content, 'content is required'),
          ...(args.kind !== undefined ? { kind: asEnum(args.kind, MEMORY_KINDS, 'kind') } : {}),
          ...(args.ideaStage !== undefined ? { ideaStage: asEnum(args.ideaStage, IDEA_STAGES, 'ideaStage') } : {}),
        });
      }
      case 'memory_update': {
        const sessionId = requireCallerSession(authContext, 'memory_update');
        const updates: { tldr?: string; content?: string; kind?: MemoryKind; ideaStage?: IdeaStage; promote?: boolean } = {};
        if (args.tldr !== undefined) updates.tldr = asString(args.tldr, 'tldr must be a non-empty string');
        if (args.content !== undefined) updates.content = asStringValue(args.content, 'content must be a string');
        if (args.kind !== undefined) updates.kind = asEnum(args.kind, MEMORY_KINDS, 'kind');
        if (args.ideaStage !== undefined) updates.ideaStage = asEnum(args.ideaStage, IDEA_STAGES, 'ideaStage');
        if (args.promote !== undefined && asBoolean(args.promote, 'promote must be a boolean')) updates.promote = true;
        if (Object.keys(updates).length === 0) throw new Error('Provide tldr and/or content to update');
        const expectedUpdatedAt = args.expectedUpdatedAt === undefined
          ? undefined
          : asFiniteNumber(args.expectedUpdatedAt, 'expectedUpdatedAt must be a finite number');
        return requireResult(
          service.updateMemory(sessionId, asString(args.id, 'id is required'), updates, expectedUpdatedAt),
          `Memory not found: ${String(args.id)}`,
        );
      }
      case 'memory_delete': {
        const sessionId = requireCallerSession(authContext, 'memory_delete');
        return requireBooleanResult(
          service.deleteMemory(sessionId, asString(args.id, 'id is required')),
          `Memory not found: ${String(args.id)}`,
        );
      }
      case 'memory_search': {
        const sessionId = requireCallerSession(authContext, 'memory_search');
        const regex = args.regex === undefined ? false : asBoolean(args.regex, 'regex must be a boolean');
        return service.searchMemories(sessionId, asStringValue(args.query, 'query is required'), {
          regex,
          limit: MEMORY_SEARCH_LIMIT,
          ...(args.kind !== undefined ? { kind: asEnum(args.kind, MEMORY_KINDS, 'kind') } : {}),
        });
      }
      case 'memory_graph': {
        const sessionId = requireCallerSession(authContext, 'memory_graph');
        return requireResult(
          service.graphMemory(sessionId, asString(args.rootId, 'rootId is required'), asGraphDepth(args.graphDepth)),
          `Memory not found: ${String(args.rootId)}`,
        );
      }
      case 'memory_export': {
        const sessionId = requireCallerSession(authContext, 'memory_export');
        const rootId = args.rootId === undefined ? undefined : asString(args.rootId, 'rootId must be a non-empty string');
        return service.exportMemories(
          sessionId,
          asMemoryExportFormat(args.format),
          rootId,
          asGraphDepth(args.graphDepth),
        );
      }
      case 'memory_link': {
        const sessionId = requireCallerSession(authContext, 'memory_link');
        return requireBooleanResult(
          service.linkMemory(
            sessionId,
            asString(args.fromId, 'fromId is required'),
            asString(args.toId, 'toId is required'),
            args.type === undefined ? undefined : asEnum(args.type, MEMORY_EDGE_TYPES, 'type'),
          ),
          'fromId must be your own memory and toId a memory you can find',
        );
      }
      case 'memory_unlink': {
        const sessionId = requireCallerSession(authContext, 'memory_unlink');
        return requireBooleanResult(
          service.unlinkMemory(
            sessionId,
            asString(args.fromId, 'fromId is required'),
            asString(args.toId, 'toId is required'),
          ),
          'Memory edge not found or is outside the authenticated caller session',
        );
      }
      case 'memory_attachment_add': {
        const sessionId = requireCallerSession(authContext, 'memory_attachment_add');
        return service.addMemoryAttachment(
          sessionId,
          asString(args.memoryId, 'memoryId is required'),
          {
            filePath: asString(args.filePath, 'filePath is required'),
            filename: asString(args.filename, 'filename is required'),
            ...(args.contentType === undefined ? {} : { contentType: asString(args.contentType, 'contentType must be a non-empty string') }),
          },
        );
      }
      case 'memory_attachment_list': {
        const sessionId = requireCallerSession(authContext, 'memory_attachment_list');
        return service.listMemoryAttachments(sessionId, asString(args.memoryId, 'memoryId is required'));
      }
      case 'memory_attachment_get': {
        const sessionId = requireCallerSession(authContext, 'memory_attachment_get');
        return service.getMemoryAttachment(
          sessionId,
          asString(args.memoryId, 'memoryId is required'),
          asString(args.attachmentId, 'attachmentId is required'),
        );
      }
      case 'memory_attachment_delete': {
        const sessionId = requireCallerSession(authContext, 'memory_attachment_delete');
        return requireBooleanResult(
          service.deleteMemoryAttachment(
            sessionId,
            asString(args.memoryId, 'memoryId is required'),
            asString(args.attachmentId, 'attachmentId is required'),
          ),
          `Attachment not found: ${String(args.attachmentId)}`,
        );
      }
      case 'mess_post': {
        const sessionId = requireCallerSession(authContext, 'mess_post');
        return service.postMess(
          sessionId,
          asString(args.text, 'text is required'),
          args.to === undefined ? undefined : asString(args.to, 'to must be a non-empty session id'),
        );
      }
      case 'mess_check': {
        const sessionId = requireCallerSession(authContext, 'mess_check');
        return service.checkMess(sessionId);
      }
      case 'mess_history': {
        const sessionId = requireCallerSession(authContext, 'mess_history');
        return service.historyMess(sessionId, {
          ...(args.sinceHours === undefined ? {} : { sinceHours: asFiniteNumber(args.sinceHours, 'sinceHours must be a finite number') }),
          ...(args.limit === undefined ? {} : { limit: asFiniteNumber(args.limit, 'limit must be a finite number') }),
          ...(args.groupBy === undefined ? {} : { groupBy: asEnum(args.groupBy, ['day', 'month'] as const, 'groupBy') }),
        });
      }
      case 'mess_search': {
        const sessionId = requireCallerSession(authContext, 'mess_search');
        return service.searchMess(sessionId, {
          query: asString(args.query, 'query is required'),
          ...(args.before === undefined ? {} : { before: asFiniteNumber(args.before, 'before must be a finite number') }),
          ...(args.after === undefined ? {} : { after: asFiniteNumber(args.after, 'after must be a finite number') }),
          ...(args.limit === undefined ? {} : { limit: asFiniteNumber(args.limit, 'limit must be a finite number') }),
          ...(args.groupBy === undefined ? {} : { groupBy: asEnum(args.groupBy, ['day', 'month'] as const, 'groupBy') }),
        });
      }
      case 'peer_list':
        return service.peerList();
      case 'peer_tools':
        return service.peerTools(asString(args.peer, 'peer is required'));
      case 'peer_call':
        return service.peerCall(
          asString(args.peer, 'peer is required'),
          asString(args.tool, 'tool is required'),
          asRecord(args.args),
        );
      case 'peer_attach':
        return service.peerAttach(
          asString(args.peer, 'peer is required'),
          asString(args.sessionId, 'sessionId is required'),
        );
      case 'peer_spawn':
        return service.peerSpawn(asString(args.peer, 'peer is required'), {
          cliType: asString(args.cliType, 'cliType is required'),
          dirPath: asString(args.dirPath, 'dirPath is required'),
          ...(typeof args.name === 'string' ? { name: args.name } : {}),
          ...(typeof args.initialPrompt === 'string' ? { initialPrompt: args.initialPrompt } : {}),
        });
      case 'mobile_pair_start':
        return service.mobilePairStart();
      case 'mobile_pair_status':
        return service.mobilePairStatus();
      case 'mobile_pair_confirm':
        return service.mobilePairConfirm(asBoolean(args.accepted, 'accepted is required'));
      case 'mobile_pair_cancel':
        return service.mobilePairCancel(
          args.reason === undefined ? undefined : asString(args.reason, 'reason must be a string'),
        );
      case 'mobile_device_list':
        return service.mobileDeviceList();
      case 'mobile_device_allow':
        return service.mobileDeviceAllow(
          asString(args.deviceId, 'deviceId is required'),
          asStringArray(args.allow, 'allow must be an array of strings'),
        );
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
}
