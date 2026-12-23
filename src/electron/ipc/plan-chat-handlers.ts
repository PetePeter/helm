/**
 * The desktop's door to the plan's conversation (docs/plan-chat.md). A window is
 * the user, so this is one of the two places that may write as the user.
 */
import { ipcMain } from 'electron';
import type { PlanChat } from '../../session/plan-chat/plan-chat.js';
import type { PlanChatSendResult, PlanChatView, PlanNotebookView } from '../../types/plan-chat.js';

type Reply<T> = ({ ok: true } & T) | { ok: false; error: string };
export type PlanChatReadReply = Reply<PlanChatView>;
export type PlanNotebookReply = Reply<PlanNotebookView>;
export type PlanChatSendReply = Reply<PlanChatSendResult>;

/** `activeChat` is asked per call: the visible profile can change. */
export function setupPlanChatHandlers(activeChat: () => Pick<PlanChat, 'read' | 'notebook' | 'sendFromUser'>): void {
  ipcMain.handle('planChat:read', (_event, input: unknown): PlanChatReadReply => reply(() => activeChat().read(input)));
  ipcMain.handle('planChat:notebook', (_event, input: unknown): PlanNotebookReply => reply(() => activeChat().notebook(input)));
  ipcMain.handle('planChat:send', (_event, input: unknown): PlanChatSendReply => reply(() => activeChat().sendFromUser(input)));
}

function reply<T>(run: () => T): Reply<T> {
  try {
    return { ok: true, ...run() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
