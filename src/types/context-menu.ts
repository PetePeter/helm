export const CONTEXT_MENU_ACTION_IDS = [
  'quick-compact',
  'rename-session',
  'toggle-freeze',
  'toggle-lock',
  'toggle-hidden',
  'toggle-keep-warm',
  'copy',
  'paste',
  'new-session',
  'new-session-with-selection',
  'new-factory',
  'clone-session',
  'switch-cli',
  'move-to-group',
  'remove-from-group',
  'move-to-grid',
  'return-from-grid',
] as const;

export type ContextMenuActionId = typeof CONTEXT_MENU_ACTION_IDS[number];

export interface ContextMenuAction {
  id: ContextMenuActionId;
  targetSessionId: string | null;
  selectedText: string;
}
