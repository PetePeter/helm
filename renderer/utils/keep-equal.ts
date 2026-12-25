/** Same content, whatever the fields are: plain data only (what IPC delivers and views derive from it). */
export function sameContent(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.hasOwn(right, key) && sameContent(left[key], right[key]));
}

/**
 * `next`, but with the previous object wherever its content did not change, so a
 * component given one entry is only redrawn when that entry is different.
 * The entries must never be edited in place.
 */
export function keepEqual<T>(previous: ReadonlyMap<string, T> | undefined, next: Map<string, T>): Map<string, T> {
  if (!previous) return next;
  for (const [key, value] of next) {
    const old = previous.get(key);
    if (old !== undefined && sameContent(old, value)) next.set(key, old);
  }
  return next;
}
