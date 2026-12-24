import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue';

const TICK_MS = 30_000;
const now = ref(Date.now());
let users = 0;
let timer: ReturnType<typeof setInterval> | undefined;

/** For data that just came in: measured against the last tick, a 30 minute limit would read "31 min left". */
export function refreshNow(): void {
  now.value = Date.now();
}

/**
 * A shared wall clock for "how old is this" labels. One interval serves every
 * row, so a list of sessions costs one timer rather than one each, and it only
 * runs while something is on screen to read it.
 */
export function useNow(): Ref<number> {
  // Nothing was ticking while no row was mounted, so the first reader must not see a stale clock.
  if (users === 0) now.value = Date.now();
  onMounted(() => {
    users++;
    now.value = Date.now();
    timer ??= setInterval(() => { now.value = Date.now(); }, TICK_MS);
  });
  onBeforeUnmount(() => {
    if (--users > 0) return;
    users = 0;
    if (timer) clearInterval(timer);
    timer = undefined;
  });
  return now;
}
