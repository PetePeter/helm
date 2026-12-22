import { defineStore } from 'pinia';
import { ref } from 'vue';
import { configClient } from '../ipc/clients.js';
import {
  DEFAULT_AUTO_MEMORY_SETTINGS,
  type AutoMemorySettings,
  type AutoMemoryState,
} from '../../src/types/auto-memory.js';

export const useAutoMemoryStore = defineStore('autoMemory', () => {
  const settings = ref<AutoMemorySettings>({ ...DEFAULT_AUTO_MEMORY_SETTINGS });
  /** Why the last save was refused; empty when it went through. */
  const error = ref('');

  function apply(state: AutoMemoryState): boolean {
    if (!state.success) return false;
    settings.value = state.settings;
    return true;
  }

  async function load(): Promise<void> {
    apply(await configClient.configGetAutoMemory());
  }

  async function save(updates: Partial<AutoMemorySettings>): Promise<void> {
    const result = await configClient.configSetAutoMemory(updates);
    if (apply(result)) {
      error.value = '';
      return;
    }
    error.value = result.success ? '' : result.error;
    // The controls bind one-way: re-read so a refused save shows the stored value.
    await load();
  }

  return { settings, error, load, save };
});
