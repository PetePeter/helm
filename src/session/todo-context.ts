import type { HookInjectionOverrides } from './hooks/hook-injections.js';
import { renderHookInjection, renderHookInjectionFor } from './hooks/hook-injections.js';
import type { SessionTodo } from '../types/todo.js';

export const TODO_SOURCE_CAP_CHARS = 800;

const LEGACY_INLINE_TODO_GUIDANCE = 'Before acting on a request with more than one step, call session_todo_add once with items: [every step] — do this first, even when the list is empty. Call session_todo_done as each step finishes, not at the end. If a step needs a user answer, park it with session_todo_wait and stop; resume it when they reply. Update the mission with session_mission_set when the direction changes.';
const LEGACY_INLINE_FACTORY_TODO_GUIDANCE = 'Before acting on a request with more than one step, call session_todo_add once with items: [every step] — do this first, even when the list is empty. Call session_todo_done as each step finishes, not at the end. If a step needs an answer, ask {{askWho}}, park the item with session_todo_wait and keep on with the steps it does not block; never stop and wait at your prompt. Update the mission with session_mission_set when the direction changes.';

function keepWholeTemplateLines(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return '';
  const lineEnd = text.lastIndexOf('\n', max - 1);
  return lineEnd < 0 ? '' : text.slice(0, lineEnd + 1);
}

function fitAroundItems(text: string, items: string, cap: number): string {
  if (text.length <= cap) return text;
  const at = text.indexOf(items);
  if (at < 0 || items.length > cap) return text.slice(0, cap);

  const templateBudget = cap - items.length;
  const prefix = keepWholeTemplateLines(text.slice(0, at), templateBudget);
  const suffix = keepWholeTemplateLines(
    text.slice(at + items.length),
    templateBudget - prefix.length,
  );
  return `${prefix}${items}${suffix}`;
}

export function renderSessionTodosPrompt(
  todos: readonly SessionTodo[],
  overrides?: HookInjectionOverrides,
  askWho: string | null = null,
  includeGuidance = true,
  cap = TODO_SOURCE_CAP_CHARS,
): string {
  if (todos.length === 0 && !includeGuidance) return '';

  const itemLines = todos.map(todo => `- ${todo.id}: ${todo.text}${todo.status === 'waiting' ? ' (waiting)' : ''}`);
  const instructions = includeGuidance
    ? askWho
      ? `Before acting on a request with more than one step, call session_todo_add once with items: [every step] — do this first, even when the list is empty. Call session_todo_done as each step finishes, not at the end. If progress depends on ${askWho}, another session or a job, park the item with session_todo_wait and keep on with work it does not block; resume it when unblocked. Update the mission with session_mission_set when the direction changes.`
      : 'Before acting on a request with more than one step, call session_todo_add once with items: [every step] — do this first, even when the list is empty. Call session_todo_done as each step finishes, not at the end. If progress depends on the user, another session or a job, park the item with session_todo_wait and keep on with work it does not block; resume it when unblocked. Update the mission with session_mission_set when the direction changes.'
    : '';
  const templateId = askWho === null ? 'todosPrompt' : 'todosPromptFactory';
  const customTemplate = overrides?.[templateId];
  const render = (items: readonly string[]): string => {
    let effectiveOverrides = overrides;
    if (customTemplate && !customTemplate.includes('{{instructions}}') && !includeGuidance) {
      const withoutLegacyGuidance = customTemplate
        .split(LEGACY_INLINE_TODO_GUIDANCE).join('')
        .split(LEGACY_INLINE_FACTORY_TODO_GUIDANCE).join('');
      effectiveOverrides = {
        ...overrides,
        [templateId]: withoutLegacyGuidance,
      };
    }
    const itemText = items.length ? items.join('\n') : '- (none)';
    return renderHookInjectionFor('todosPrompt', askWho, {
      items: itemText,
      instructions,
    }, effectiveOverrides);
  };

  const complete = render(itemLines);
  if (complete.length <= cap) return complete;
  if (itemLines.length === 0) return fitAroundItems(complete, '- (none)', cap);

  let smallest: { text: string; items: string } | undefined;
  for (let shown = itemLines.length - 1; shown >= 0; shown--) {
    const omitted = itemLines.length - shown;
    const items = [...itemLines.slice(0, shown), `+${omitted} more: session_todo_list`];
    const itemText = items.join('\n');
    if (itemText.length > cap) continue;
    const candidate = render(items);
    if (candidate.length <= cap) return candidate;
    smallest = { text: candidate, items: itemText };
  }
  if (smallest) return fitAroundItems(smallest.text, smallest.items, cap);
  const overflow = `+${itemLines.length} more: session_todo_list`;
  return fitAroundItems(render([overflow]), overflow, cap);
}

export function renderSessionEtaPrompt(overrides?: HookInjectionOverrides): string {
  return renderHookInjection('etaPrompt', {}, overrides);
}

export function renderSessionTodoContext(
  todos: readonly SessionTodo[],
  overrides?: HookInjectionOverrides,
  askWho: string | null = null,
  includeTodoGuidance = true,
): string {
  return [
    renderSessionTodosPrompt(todos, overrides, askWho, includeTodoGuidance),
    renderSessionEtaPrompt(overrides),
  ].filter(Boolean).join('\n');
}

/** Put the current checklist beside persistent manifesto text on API reset paths. */
export function appendSessionTodoContext(
  manifestoContext: string,
  todos: readonly SessionTodo[],
  overrides?: HookInjectionOverrides,
  askWho: string | null = null,
): string {
  return [manifestoContext.trim(), renderSessionTodoContext(todos, overrides, askWho)].filter(Boolean).join('\n\n');
}
