/**
 * Wait for background work to finish, but never longer than `ms`. Quit paths use
 * it: work worth finishing (a snapshot still streaming) must not be able to hold
 * the app open, and a task that fails counts as settled.
 *
 * Resolves true when every task settled in time, false when the limit hit first.
 */
export async function settleWithin(tasks: Array<Promise<unknown>>, ms: number): Promise<boolean> {
  if (tasks.length === 0) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); });
  const done = Promise.allSettled(tasks).then(() => true as const);
  try {
    return await Promise.race([done, limit]);
  } finally {
    clearTimeout(timer);
  }
}
