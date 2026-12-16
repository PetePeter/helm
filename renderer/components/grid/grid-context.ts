import { inject, provide, type InjectionKey } from 'vue';
import type { GridWindowApi } from '../../composables/useGridWindow.js';

const GRID_KEY: InjectionKey<GridWindowApi> = Symbol('grid-window');

export function provideGridContext(api: GridWindowApi): void {
  provide(GRID_KEY, api);
}

export function useGridContext(): GridWindowApi {
  const api = inject(GRID_KEY);
  if (!api) throw new Error('Grid components must render inside GridWindow');
  return api;
}
