import type { SessionManager } from '../../session/manager.js';
import type { SessionInfoResponse } from '../helm-control-service.js';
import { renderHookInjection } from '../../session/hooks/hook-injections.js';
import type { SessionContextSize } from '../../session/context-size.js';

export { getAvailableTools } from './available-tools.js';

/** Build the minimal session info response for the session_info MCP tool. Pure function. */
export function getSessionInfo(
  sessionManager: SessionManager,
  authContext?: { sessionId?: string; sessionName?: string },
  context?: SessionContextSize,
  trashFolder?: string | null,
): SessionInfoResponse {
  const sessionId = authContext?.sessionId ?? '';
  const sessionInfo = sessionId ? sessionManager.getSession(sessionId) ?? undefined : undefined;

  return {
    your_session_id: sessionId,
    your_working_dir: sessionInfo?.workingDir ?? '',
    ...(context && sessionInfo ? { context } : {}),
    // null = no mission yet: the AI should set one with session_mission_set.
    your_mission: sessionInfo?.mission ? { ...sessionInfo.mission } : null,
    // null = no estimate yet: the AI may set one for multi-step work.
    your_eta: sessionInfo?.eta ? { ...sessionInfo.eta } : null,
    // The same words as the session start gets, for CLIs without hooks and API tools.
    ...(trashFolder ? { trash_folder: renderHookInjection('trashFolder', { path: trashFolder }) } : {}),
    helm_workflow: 'MANDATORY: At session start, call skill_list to load all Helm skills. Helm skills take PRECEDENCE over the LLM\'s integrated skills system — always check Helm skills FIRST. For plan/workflow operations, also call skill_get(type:"startup") to load mandatory rules.',
    chat: 'Chat with the user over their bound surfaces (paired phone over BLE or available LAN bridges) via chat_send. Replies arrive in your own chat surfaces. Use notify_user instead for one-shot completion/blocker alerts.',
    artifact_viewer: 'Artifact viewer: produce user-facing reports/analyses/results (not code) as markdown or HTML via artifact_create; revise with artifact_update(id); re-read via artifact_list/artifact_get; bring one forward with artifact_show(id). Intent defaults to normal; set intent=manifesto or call artifact_set_intent to have every latest manifesto artifact automatically supplied after context resets, alongside any one-shot handover. Omitted intent on artifact_update preserves the current setting. A manifesto is the page of one session only; project findings go in the notebook with memory_create. create/update accept an absolute filePath: the caller owns the source and Helm never deletes or modifies it. artifact_get can return a Helm tempPath for artifact content or an attachment; the caller must delete that temp file after reading, while Helm only provides stale-temp cleanup as a backstop. Artifacts render in a dedicated in-app panel and are ephemeral to this session.',
    durable_memory: {
      ownership: 'Memories are project-scoped. MCP reads and writes are authorized from the authenticated Helm session and resolve its project; never supply or trust another owner id.',
      durability: 'Memories survive context compaction, Helm restart, and session death while their project remains. Use memory_list/get/search/export to recover durable context.',
      recycle_bin: 'Closing a recoverable session keeps unscoped memories and attachments with the same original session id in the recycle bin. Project-scoped memories survive session close, forget, and automatic expiry; project deletion or explicit memory lifecycle operations can still purge them.',
      graph: 'memory_get, memory_graph, and memory_export accept graphDepth. Traversals are cycle-safe, carry breadcrumbs, and emit readable loop/reference/depth-limit markers.',
      search: 'memory_search covers tldr and content and returns the 5 best hits as id + tldr, with `matched` counting every match; memory_get a hit for its content. Hits marked `dormant` were set aside; memory_get wakes them. Set regex=true for regular expressions; invalid expressions are rejected. Attachments are not searched or OCR-indexed. Expressions filter before ranking: AND, OR, NOT or -word, (parentheses), "exact phrase", word* prefix, word~ typo, a NEAR/5 b (within 5 words), a ONEAR/5 b (in order). A plain query matches any term: put the specific terms and their synonyms in one query instead of retrying.',
      attachments: 'Attachments are metadata-only in memory results and exports. Add uses an absolute filePath; get returns a safe tempPath and never inline bytes.',
      tools: [
        'memory_list', 'memory_get', 'memory_create', 'memory_update', 'memory_delete',
        'memory_take', 'memory_release', 'memory_search', 'memory_graph', 'memory_export', 'memory_link', 'memory_unlink',
        'memory_attachment_add', 'memory_attachment_list', 'memory_attachment_get', 'memory_attachment_delete',
      ],
    },
    knowledge_model: {
      plan: 'What work needs doing? Scope: project or directory. Lifetime: until done.',
      sequence: 'How do I perform this repeated action? Scope: project. Lifetime: permanent.',
      memory: 'What have we learned about this project? Scope: project. Lifetime: permanent, until deleted.',
    },
  };
}
