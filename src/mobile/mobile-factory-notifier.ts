/** Tells a profile's phones that one of its factories was paused or resumed. */
import type { ProfileRuntime } from '../session/profile-runtime.js';
import { logger } from '../utils/logger.js';
import { ProfileBindings } from './profile-bindings.js';

type FactoryRuntime = Pick<ProfileRuntime, 'userProfileId' | 'factoryManager'>;

export class MobileFactoryNotifier extends ProfileBindings<FactoryRuntime> {
  constructor(private readonly notify: (userProfileId: string) => void) { super(); }

  protected bind({ userProfileId, factoryManager }: FactoryRuntime): () => void {
    const paused = () => {
      try { this.notify(userProfileId); }
      catch (error) { logger.warn(`[MobileFactories] Could not notify phones: ${error}`); }
    };
    factoryManager.on('paused', paused);
    return () => factoryManager.off('paused', paused);
  }
}
