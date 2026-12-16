/**
 * An async mutex per key: work under the same key runs one at a time, in call order; work under
 * different keys does not wait. Not re-entrant (a task that asks for its own key waits on itself),
 * so a task must never call back into code that takes the same key.
 *
 * The factory uses it for git: concurrent worktree creation, removal and merging in one repository
 * race on git's own index and ref locks, and a worker-cap check followed by an async spawn is a
 * check-then-act that two callers can both pass.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(task, task);
    const tail = result.then(() => undefined, () => undefined);
    this.tails.set(key, tail);
    try {
      return await result;
    } finally {
      // Forget the key once nobody queued behind us, so the map does not grow with every repository ever seen.
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
