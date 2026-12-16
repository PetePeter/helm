import type { HookInjectionOverrides } from './hooks/hook-injections.js';
import { renderHookInjection, renderHookInjectionFor } from './hooks/hook-injections.js';
import type { SessionTodo } from '../types/todo.js';

export function renderSessionTodoContext(
  todos: readonly SessionTodo[],
  overrides?: HookInjectionOverrides,
  askWho: string | null = null,
): string {
  const items = todos.map(todo => `- ${todo.id}: ${todo.text}${todo.status === 'waiting' ? ' (waiting on user)' : ''}`);
  return [
    renderHookInjectionFor('todosPrompt', askWho, { items: items.length ? items.join('\n') : '- (none)' }, overrides),
    renderHookInjection('etaPrompt', {}, overrides),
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
