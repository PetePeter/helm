import { ref } from 'vue';

/** Runs a settings change: `busy` while it runs, and why it failed in `error` until the next one. */
export function useSettingAction() {
  const error = ref('');
  const busy = ref(false);

  async function run<T extends { success: boolean; error?: string }>(work: () => Promise<T>): Promise<T | null> {
    busy.value = true;
    error.value = '';
    try {
      const result = await work();
      if (!result.success) error.value = result.error ?? 'That did not work.';
      return result;
    } catch (caught) {
      error.value = caught instanceof Error ? caught.message : String(caught);
      return null;
    } finally {
      busy.value = false;
    }
  }

  return { error, busy, run };
}
