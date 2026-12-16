/**
 * Which initial-prompt items a factory role gets. Factory sessions run unattended, so the
 * free-text items a user writes for themselves ("plan first, wait for my confirmation")
 * halt them (UAT U3). Mechanical items (slash commands, bare keys and waits) set the CLI up
 * and are sent to every session. An item's explicit interactiveOnly flag wins over the guess.
 */
import type { SequenceListItem } from './loader.js';

/** True when the item is prose: anything but a slash command or bare key and wait tokens. */
export function derivedInteractiveOnly(sequence: string): boolean {
  const text = sequence.replace(/\{[^{}]*\}/g, '').trim();
  return text !== '' && !text.startsWith('/');
}

export function isInteractiveOnly(item: SequenceListItem): boolean {
  return item.interactiveOnly ?? derivedInteractiveOnly(item.sequence ?? '');
}

/** The items a session gets: all of them when interactive, the mechanical ones for a factory role. */
export function initialPromptFor(items: readonly SequenceListItem[] | undefined, factoryRole: boolean): SequenceListItem[] | undefined {
  if (!items || !factoryRole) return items as SequenceListItem[] | undefined;
  return items.filter(item => !isInteractiveOnly(item));
}
