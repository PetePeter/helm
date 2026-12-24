/**
 * The colour of a person in a plan's conversation: name, bubble and badge.
 * The main process hands out the numbers (docs/plan-chat.md), so the desktop and
 * the phone agree on who is who; only this file turns a number into a colour here.
 *
 * Kept apart from state-colors.ts on purpose: a colour here means a person, never
 * an activity or a status. Lime is the user's own and must not appear in the list.
 */
const PERSON_COLORS = [
  '#c58af0', // purple
  '#5fd3d3', // teal
  '#ff9f43', // orange
  '#ff8fc7', // pink
  '#e3c98a', // sand
  '#e88f86', // salmon
  '#a9bccf', // steel
  '#b89f8a', // taupe
] as const;

/** Number 0: somebody who left before getting a number. */
const NO_COLOR = 'var(--text-secondary)';

export function planPersonColor(colour: number): string {
  if (!Number.isInteger(colour) || colour < 1) return NO_COLOR;
  return PERSON_COLORS[(colour - 1) % PERSON_COLORS.length];
}

/** Sets `--person` for an element and what is in it. */
export function planPersonStyle(person: { colour: number } | undefined): Record<string, string> {
  return person ? { '--person': planPersonColor(person.colour) } : {};
}
