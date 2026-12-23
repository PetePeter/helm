/**
 * Tells a profile's phones that one of its factories was paused or resumed.
 *
 * Bound per runtime, not once at start: profiles are added and removed while Helm runs, and a
 * profile's phones only hear of flips in their own profile. add() is idempotent and remove() safe
 * for an id that was never added, so the profile rollback path may call either.
 */
import type { ProfileRuntime } from '../session/profile-runtime.js';
import { logger } from '../utils/logger.js';

type FactoryRuntime = Pick<ProfileRuntime, 'userProfileId' | 'factoryManager'>;

export class MobileFactoryNotifier {
  private readonly unbind = new Map<string, () => void>();

  constructor(private readonly notify: (userProfileId: string) => void) {}

  add(runtime: FactoryRuntime): void {
    const { userProfileId, factoryManager } = runtime;
    if (this.unbind.has(userProfileId)) return;
    const paused = () => {
      try { this.notify(userProfileId); }
      catch (error) { logger.warn(`[MobileFactories] Could not notify phones: ${error}`); }
    };
    factoryManager.on('paused', paused);
    this.unbind.set(userProfileId, () => factoryManager.off('paused', paused));
  }

  remove(userProfileId: string): void {
    this.unbind.get(userProfileId)?.();
    this.unbind.delete(userProfileId);
  }

  dispose(): void {
    for (const id of [...this.unbind.keys()]) this.remove(id);
  }
}
