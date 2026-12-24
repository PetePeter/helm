/** A change of a profile's User Tasks board nudges its phones to refetch, so an open screen stays live. */
import type { ProfileRuntime } from '../session/profile-runtime.js';
import { logger } from '../utils/logger.js';
import { ProfileBindings } from './profile-bindings.js';

type UserTaskRuntime = Pick<ProfileRuntime, 'userProfileId' | 'userTaskManager'>;

/** The slice of MobileChatBridge this drives. */
export interface MobileUserTaskSink {
  sendUserTasksChanged(userProfileId: string): boolean;
}

export class MobileUserTaskNotifier extends ProfileBindings<UserTaskRuntime> {
  constructor(private readonly sink: MobileUserTaskSink) { super(); }

  protected bind({ userProfileId, userTaskManager }: UserTaskRuntime): () => void {
    const changed = () => {
      try { this.sink.sendUserTasksChanged(userProfileId); }
      catch (error) { logger.warn(`[MobileUserTasks] Could not notify phones: ${error}`); }
    };
    userTaskManager.on('userTasks:changed', changed);
    return () => userTaskManager.off('userTasks:changed', changed);
  }
}
