/**
 * useSessionTempUsage: the size of the session temp folders, for the recycle bin window.
 *
 * One measurement at a time: a request during one starts a single new one after it, so "Forget all"
 * does not walk the folders once per session. While Helm is still deleting, it looks again until
 * the amount stops changing (a locked folder stays until the next start).
 */
import { ref } from 'vue';
import { recycleBinClient } from '../ipc/clients.js';
import type { SessionTempUsage } from '../../src/types/recycle-bin.js';

const DELETING_RECHECK_MS = 3_000;

const usage = ref<SessionTempUsage | null>(null);
const measuring = ref(false);
let active = false;
let again = false;
let recheck: ReturnType<typeof setTimeout> | undefined;

/** The window opened: forget the old number and measure. */
function start(): void {
  active = true;
  usage.value = null;
  void measure();
}

/** The window closed: no further measurement starts. */
function stop(): void {
  active = false;
  again = false;
  clearTimeout(recheck);
}

async function measure(): Promise<void> {
  clearTimeout(recheck);
  if (!active) return;
  if (measuring.value) {
    again = true;
    return;
  }
  measuring.value = true;
  const before = usage.value?.deletingBytes;
  let result: SessionTempUsage | null = null;
  try {
    result = await recycleBinClient.recycleBinTempUsage();
  } catch {
    // Shown as unknown.
  }
  measuring.value = false;
  if (!active) return;
  if (again) {
    again = false;
    void measure();
    return;
  }
  usage.value = result;
  if (result && result.deletingBytes > 0 && result.deletingBytes !== before) {
    recheck = setTimeout(() => { void measure(); }, DELETING_RECHECK_MS);
  }
}

export function useSessionTempUsage() {
  return { usage, measuring, start, stop, measure };
}
