import { configClient } from './ipc/clients.js';
import type { useToast } from './composables/useToast.js';

/** Once at start: say it when the session temp folder is not there, or could not be moved (docs/session-temp-folder.md). */
export async function warnAboutSessionTempFolder(addToast: ReturnType<typeof useToast>['addToast']): Promise<void> {
  try {
    const { unavailable, problem } = await configClient.configGetSessionTempFolder();
    if (!unavailable && !problem) return;
    const what = unavailable
      ? `Sessions use the normal temp folder of this PC now: ${unavailable}. Nothing was deleted.`
      : `The session temp folder was not moved: ${problem}. The old place is still in use and nothing is lost.`;
    addToast({ message: `${what} See Settings > System > Session temp folder.`, type: 'error', persistent: true, key: 'session-temp-folder' });
  } catch (error) {
    console.warn('[SessionTemp] Could not read where the session temp folder is', error);
  }
}
