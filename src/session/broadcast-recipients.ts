/**
 * Who gets a user broadcast (docs/broadcast.md): the ROOT AI chats, meaning factory managers and
 * individual sessions. The one function behind the preview, the count, the send and the last check
 * before the text is written, so they cannot disagree.
 *
 * The final test is an allow-list: a session whose input is not known to be an AI chat is skipped,
 * because in a plain shell the notice would run as a command.
 */
import type { SessionInfo } from '../types/session.js';
import { ADHOC_ROLE_ID, FACTORY_MANAGER_ROLE_ID } from './role-manager.js';
import { isShowingStartupPrompt } from './startup-prompt-gate.js';
import { cliTypeProvider, inferCliProvider, type CliProviderHint } from './hooks/hook-providers.js';

export type BroadcastRecipientKind = 'factoryManager' | 'individual';

export type BroadcastSkipReason =
  | 'remotePeer' | 'operator' | 'helper' | 'factoryMember' | 'childSession'
  | 'frozen' | 'notRunning' | 'notAiChat' | 'cliExited' | 'notReady' | 'atPrompt';

export interface BroadcastRecipient {
  sessionId: string;
  name: string;
  kind: BroadcastRecipientKind;
}

export interface BroadcastChoice {
  recipients: BroadcastRecipient[];
  skipped: Array<{ sessionId: string; name: string; reason: BroadcastSkipReason }>;
  /** Neither of the two: whether their CLI is live could not be found out. Nothing may be written to them. */
  unknown: Array<{ sessionId: string; name: string }>;
}

export type BroadcastCliEntry = CliProviderHint & { api?: unknown; comfyUi?: unknown };

export interface BroadcastFacts {
  cliEntry: (cliType: string) => BroadcastCliEntry | null | undefined;
  isRunning: (sessionId: string) => boolean;
  /** On Windows the PTY outlives a CLI that quit, as cmd.exe. */
  hasCliExited: (sessionId: string) => boolean;
  /** Positive proof that the CLI is up in the PTY, with a screen Helm can read. A launch that failed leaves only the shell, and no sign of an exit. Null when Helm could not find out. */
  isCliLive: (sessionId: string) => boolean | null;
  /** The screen shows a question with a marked answer, which an Enter would choose. */
  isAtPrompt: (sessionId: string) => boolean;
}

export function chooseBroadcastRecipients(sessions: readonly SessionInfo[], facts: BroadcastFacts): BroadcastChoice {
  const byId = new Map(sessions.map(session => [session.id, session]));
  const choice: BroadcastChoice = { recipients: [], skipped: [], unknown: [] };
  for (const session of sessions) {
    const { id: sessionId, name } = session;
    const reason = skipReason(session, byId, facts);
    if (reason === 'unknown') choice.unknown.push({ sessionId, name });
    else if (reason) choice.skipped.push({ sessionId, name, reason });
    else choice.recipients.push({ sessionId, name, kind: isFactoryManager(session) ? 'factoryManager' : 'individual' });
  }
  return choice;
}

const isFactoryManager = (session: SessionInfo): boolean => session.factoryRoleId === FACTORY_MANAGER_ROLE_ID;

function skipReason(session: SessionInfo, byId: ReadonlyMap<string, SessionInfo>, facts: BroadcastFacts): BroadcastSkipReason | 'unknown' | null {
  if (session.remote) return 'remotePeer';
  if (session.role === 'operator') return 'operator';
  if (session.helperForFactoryId) return 'helper';
  if (!isFactoryManager(session)) {
    if (session.factoryRoleId && session.factoryRoleId !== ADHOC_ROLE_ID) return 'factoryMember';
    if (isChild(session, byId)) return 'childSession';
  }
  if (session.frozen) return 'frozen';
  if (!facts.isRunning(session.id)) return 'notRunning';
  const entry = facts.cliEntry(session.cliType);
  if (!isAiChat(session, entry)) return 'notAiChat';
  if (session.apiTool) return null; // Helm hosts it: there is no shell underneath
  if (facts.hasCliExited(session.id)) return 'cliExited';
  const live = facts.isCliLive(session.id);
  if (live === null) return 'unknown';
  if (!live) return 'notReady';
  if (isShowingStartupPrompt(session) || facts.isAtPrompt(session.id)) return 'atPrompt';
  return null;
}

/**
 * Started by another session that is still open. The Operator is no root itself, so work it hands
 * out counts as one; so does a session whose parent has closed.
 */
function isChild(session: SessionInfo, byId: ReadonlyMap<string, SessionInfo>): boolean {
  if (session.subagentOf) return true;
  const parent = session.createdBySessionId ? byId.get(session.createdBySessionId) : undefined;
  return parent !== undefined && parent.role !== 'operator';
}

function isAiChat(session: SessionInfo, entry: BroadcastCliEntry | null | undefined): boolean {
  if (session.comfyUiTool || !entry || entry.comfyUi) return false;
  // The type can be edited while the session runs, so both must say it: a mismatch may be a bare shell.
  if (entry.api || session.apiTool) return Boolean(entry.api && session.apiTool);
  // An explicit "Not mapped" is a shell whatever it is named; inferCliProvider would go by the name.
  if (cliTypeProvider(entry) === null) return false;
  return inferCliProvider(entry) !== null;
}
