import * as fs from 'fs';
import * as path from 'path';
import type { ConfigLoader } from '../../config/loader.js';
import type { SessionManager } from '../../session/manager.js';
import type { ChatBroker } from '../../session/chat/chat-broker.js';
import type { ChatOutboundMessage, ChatTurnUsage } from '../../session/chat/chat-bridge.js';
import { resolveSessionContextSize } from '../../session/context-size.js';
import { factoryContextLimitsFor, resolveContextLimits } from '../../session/context-limits.js';
import type { Factory } from '../../types/factory.js';
import type { SessionInfo } from '../../types/session.js';

export type ChatAttachmentInspection =
  | { valid: true; size: number }
  | { valid: false; reason: string };

/** Shared generic path checks let a transport wrapper inspect size after validation. */
export function inspectChatAttachment(filePath: string): ChatAttachmentInspection {
  if (!path.isAbsolute(filePath)) return { valid: false, reason: 'File path must be absolute' };
  if (!fs.existsSync(filePath)) return { valid: false, reason: `File not found: ${filePath}` };
  const stats = fs.statSync(filePath);
  if (!stats.isFile()) return { valid: false, reason: `Not a file: ${filePath}` };
  return { valid: true, size: stats.size };
}

/** Transport-neutral chat sends addressed to the caller's own Helm session. */
/** What chat_send reports: `sent` is true when at least one surface (desktop Chat included) has the reply. */
export interface ChatSendOutcome {
  sent: boolean;
  reason?: string;
  deliveredTo?: string[];
  notDelivered?: string[];
}

export class HelmChatService {
  private chatBroker: ChatBroker | null = null;

  constructor(
    private readonly configLoader: ConfigLoader,
    private readonly sessionManager: SessionManager,
  ) {}

  /** Late-bound: a member's factory, whose own amber/red limits win over the CLI type's. */
  setFactoryLookup(lookup: (factoryId: string) => Factory | null): void {
    this.factoryLookup = lookup;
  }
  private factoryLookup: ((factoryId: string) => Factory | null) | null = null;

  setChatBroker(broker: ChatBroker | null): void {
    this.chatBroker = broker;
  }

  async sendChat(
    sessionRef: string,
    message: string,
    filePath?: string,
    usage?: ChatTurnUsage,
  ): Promise<ChatSendOutcome> {
    if (filePath) {
      const attachment = inspectChatAttachment(filePath);
      if (!attachment.valid) return { sent: false, reason: attachment.reason };
    }

    // Chat replies are addressed by session ID only; names are never resolved.
    const session = this.sessionManager.getSession(sessionRef);
    if (!session) return { sent: false, reason: `Session not found by ID: ${sessionRef}` };

    const badge = this.usageBadge(session, usage);
    return this.fanOut({
      sessionId: session.id,
      text: message,
      ...(filePath ? { filePath } : {}),
      ...(badge ? { usage: badge } : {}),
    });
  }

  /**
   * A reply kept in the desktop Chat pane IS delivered, even when no live surface took it: an
   * agent told "not sent" for a reply the user can read reports a delivered reply as failed (U23).
   * So the result names where it landed and where it did not.
   */
  private async fanOut(message: ChatOutboundMessage): Promise<ChatSendOutcome> {
    if (!this.chatBroker) return { sent: false, reason: 'No chat surface is registered' };

    const results = await this.chatBroker.send(message);
    const deliveredTo: string[] = [];
    const notDelivered: string[] = [];
    if (results.some(result => result.saved)) deliveredTo.push('desktop chat (saved)');
    for (const result of results) {
      if (result.sent) deliveredTo.push(result.provider);
      else notDelivered.push(`${result.provider}: ${result.reason ?? 'not sent'}`);
    }
    if (deliveredTo.length === 0) {
      return { sent: false, reason: notDelivered.join('; ') || 'No chat surface is registered' };
    }
    return { sent: true, deliveredTo, ...(notDelivered.length ? { notDelivered } : {}) };
  }

  private usageBadge(session: SessionInfo, reported: ChatTurnUsage | undefined): ChatTurnUsage | undefined {
    const cliEntry = this.configLoader.getCliTypeEntry(session.cliType);
    const usage = this.contextUsage(session, reported, cliEntry);
    const limits = usage && resolveContextLimits(cliEntry, usage.contextWindow,
      factoryContextLimitsFor(session.factoryId ? this.factoryLookup?.(session.factoryId) : null, session));
    return limits ? { ...usage, contextAmber: limits.amber, contextRed: limits.red } : usage;
  }

  private contextUsage(
    session: SessionInfo,
    reported: ChatTurnUsage | undefined,
    cliEntry: ReturnType<ConfigLoader['getCliTypeEntry']>,
  ): ChatTurnUsage | undefined {
    if (!reported && session.contextUsage?.source === 'statusline') {
      return {
        contextTokens: session.contextUsage.tokens,
        ...(session.contextUsage.window !== undefined ? { contextWindow: session.contextUsage.window } : {}),
      };
    }
    if (reported) {
      const contextWindow = reported.contextWindow ?? cliEntry?.contextWindow;
      return contextWindow ? { ...reported, contextWindow } : reported;
    }

    const context = resolveSessionContextSize({
      cliTranscriptPath: session.cliTranscriptPath,
      provider: cliEntry?.provider,
      apiTool: session.apiTool,
      comfyUiTool: session.comfyUiTool,
      remote: session.remote,
    }, { contextWindow: cliEntry?.contextWindow });
    if (!context.known) return undefined;
    return {
      contextTokens: context.tokens,
      ...(context.window !== undefined ? { contextWindow: context.window } : {}),
    };
  }
}
