import { REQUIRED_PLAN_DESCRIPTION_SECTIONS } from './definitions.js';

export function getToolReminder(name: string): string {
  if (name === 'session_send_text') {
    return 'Reminder: for inter-LLM handoffs, submit must stay true/default. Delivery is in deliveryStatus; if confirmed, end your turn — the reply arrives as a message. Do not poll.';
  }
  if (name === 'session_send_input') {
    return 'Reminder: session_send_input sends raw terminal keystrokes — no HELM_MSG envelope, so no reply will come back by message.';
  }
  if (name === 'session_read_terminal') {
    return 'Reminder: busy polling is discouraged — the next read of this terminal is allowed in 5 minutes. End your turn; a message will wake you.';
  }
  if (name === 'session_info') {
    return 'Reminder: if a Helm plan is assigned and you are implementing it, claim it by calling session_plan_claim with your sessionId and the planId.';
  }
  if (name === 'plan_create') {
    return `Reminder: creating a plan does not assign ownership. Plan descriptions should include: ${REQUIRED_PLAN_DESCRIPTION_SECTIONS.join(', ')}. For blocking questions, create a separate "QUESTION: ..." plan and link it to the original blocked plan with plan_nextplan_link. When you begin implementation, call session_plan_claim with your sessionId and planId to claim it.`;
  }
  if (name === 'plan_set_state') {
    return 'Reminder: to claim work and show the badge on the session row, call session_plan_claim after setting state.';
  }
  if (name === 'plan_complete') {
    return 'Reminder: fetch skill_get(type: "memorising") and record what you learned as durable memory. Tell the user exactly what to test, then inspect followUpPlans.';
  }
  if (name === 'session_plan_claim') {
    return 'Reminder: session_plan_claim joins the ordered member list; inspect plan_get first, and do not redo work already underway. The first member leads. Before starting, fetch skill_get(type: "recalling") and search memory for what this project already knows about the work.';
  }
  if (name === 'sequence_list' || name === 'sequence_update') {
    return 'Reminder: read the latest sequence with sequence_get and pass its updatedAt as expectedUpdatedAt when editing.';
  }
  return '';
}
