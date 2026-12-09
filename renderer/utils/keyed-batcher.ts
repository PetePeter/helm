/**
 * Coalesce high-frequency keyed updates into one apply per time window.
 * Later updates for the same key are merged into earlier ones; keys keep
 * first-arrival order. Uses a timer rather than rAF so updates still land
 * while the window is hidden or minimised.
 */
export function createKeyedBatcher<T>(
  apply: (entries: Map<string, T>) => void,
  merge: (prev: T, next: T) => T,
  windowMs: number,
): { push(key: string, value: T): void } {
  let pending = new Map<string, T>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  return {
    push(key, value) {
      const prev = pending.get(key);
      pending.set(key, prev === undefined ? value : merge(prev, value));
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        const entries = pending;
        pending = new Map();
        apply(entries);
      }, windowMs);
    },
  };
}
