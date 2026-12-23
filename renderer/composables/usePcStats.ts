import { onBeforeUnmount, onMounted, shallowRef, type ShallowRef } from 'vue';
import { eventsClient } from '../ipc/clients.js';
import type { PcStats } from '../../src/types/pc-stats.js';

/**
 * The PC's CPU, RAM and disks, mirrored from the main process (docs/pc-stats.md).
 * null = nothing known, so show nothing.
 */
export function usePcStats(): Readonly<ShallowRef<PcStats | null>> {
  const stats = shallowRef<PcStats | null>(null);
  let unsubscribe: (() => void) | undefined;

  onMounted(async () => {
    try {
      unsubscribe = eventsClient.onPcStatsChanged((next) => { stats.value = next; });
      const first = await eventsClient.pcStatsGet();
      // An update that came in meanwhile is newer than this answer.
      stats.value ??= first;
    } catch (error) {
      console.warn('[PcStats] Could not read the PC stats:', error);
    }
  });
  onBeforeUnmount(() => unsubscribe?.());

  return stats;
}
