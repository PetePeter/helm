/**
 * The one alphabetical order for user-facing name lists (project dropdowns and
 * pickers): case-insensitive, numbers in natural order ("p2" before "p10").
 */

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

export const compareNames = (a: string, b: string): number => collator.compare(a, b);

/** A sorted copy; the input is untouched. */
export function sortByName<T>(items: readonly T[], nameOf: (item: T) => string = item => (item as { name: string }).name): T[] {
  return [...items].sort((a, b) => compareNames(nameOf(a), nameOf(b)));
}
