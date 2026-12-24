/**
 * The huddle's item in the session list: opening it, and what it does NOT do. It stands for several sessions,
 * so nothing that acts on "the selected session" may pick one of them; that goes through the workers' own
 * buttons in the conversation.
 */
import { PANE_SESSIONS } from '../dock-types.js';
import { sessionsState } from '../stores/sessions-screen.js';
import { useNavigationStore } from '../stores/navigation.js';
import { useChipBarStore } from '../stores/chip-bar.js';
import { usePlanChatStore } from '../stores/plan-chat.js';
import { isItemEditorVisible } from '../stores/item-editor-registry.js';

/** Open the workers' shared conversation. The list stays on the item, so closing returns to it. */
export async function openHuddle(planId: string): Promise<void> {
  const index = sessionsState.navList.findIndex(item => item.type === 'huddle' && item.id === planId);
  const leadId = sessionsState.navList[index]?.sessionIds?.[0];
  if (!leadId) return;
  sessionsState.activeFocus = 'sessions';
  sessionsState.sessionsFocusIndex = index;
  sessionsState.cardColumn = 0;
  useNavigationStore().captureCurrentFocus();
  const planChat = usePlanChatStore();
  planChat.openOnConversation();
  await useChipBarStore().openPlan(planId, leadId);
  if (!isItemEditorVisible()) planChat.endOpenTab();
}

/** The list has the keys and a huddle is selected in it. In a terminal or chat the keys mean the session shown there. */
export function huddleHasKeys(focusedPaneId: string | null): boolean {
  return (focusedPaneId === null || focusedPaneId === PANE_SESSIONS)
    && sessionsState.activeFocus === 'sessions'
    && useNavigationStore().focusedNavItem?.type === 'huddle';
}
