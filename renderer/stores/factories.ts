/**
 * Factories store — the renderer's mirror of the backend's factory status.
 *
 * The backend is the only authority; this store never edits a factory locally.
 * It holds what the pane needs between pushes: which factory is shown and which
 * managers the user collapsed (both keyed by id so a rebuilt tree keeps them).
 */

import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type { FactoryNode } from '../../src/types/factory.js';
import { bridgeFactorySource, type FactoryCreateResult, type FactoryManagerLaunch, type FactoryPatch, type FactorySource, type FactoryUpdateResult } from '../factory/factory-source.js';
import type { CreateFactoryParams } from '../../src/session/factory-manager.js';

let source: FactorySource = bridgeFactorySource;

/** Swap the backend seam. Tests use a fake bridge here; production never calls it. */
export function setFactorySource(next: FactorySource): void {
  source = next;
}

export const useFactories = defineStore('factories', () => {
  const factories = ref<FactoryNode[]>([]);
  const showAll = ref(false);
  const selectedId = ref<string | null>(null);
  const collapsedIds = ref<string[]>([]);
  const loaded = ref(false);
  /** Set while the New factory form is open: the project it starts on (null = none chosen yet). */
  const createFor = ref<{ projectId: string | null } | null>(null);

  /** The factory on screen: the chosen one, else the first so the pane is never blank. */
  const selected = computed<FactoryNode | undefined>(
    () => factories.value.find(factory => factory.id === selectedId.value) ?? factories.value[0],
  );
  const collapsed = computed(() => new Set(collapsedIds.value));

  // A newer status (pushed or fetched) invalidates any older fetch still in flight.
  let revision = 0;
  let unsubscribe: (() => void) | null = null;

  function apply(next: FactoryNode[]): void {
    factories.value = next;
    loaded.value = true;
  }

  async function refresh(): Promise<void> {
    const mine = ++revision;
    const status = await source.status();
    if (mine === revision) apply(status.factories);
  }

  /** Idempotent: load once and follow pushes until `stop()`. */
  function start(): void {
    if (unsubscribe) return;
    unsubscribe = source.subscribe(status => {
      revision++;
      apply(status.factories);
    });
    void refresh();
  }

  function stop(): void {
    unsubscribe?.();
    unsubscribe = null;
  }

  function select(factoryId: string): void {
    showAll.value = false;
    selectedId.value = factoryId;
  }

  /** Seed from the saved Session List prefs at startup. */
  function setCollapsed(ids: readonly string[]): void {
    collapsedIds.value = [...ids];
  }

  function toggleCollapsed(sessionId: string): void {
    collapsedIds.value = collapsedIds.value.includes(sessionId)
      ? collapsedIds.value.filter(id => id !== sessionId)
      : [...collapsedIds.value, sessionId];
  }

  async function update(factoryId: string, patch: FactoryPatch): Promise<FactoryUpdateResult> {
    if (Object.keys(patch).length === 0) return { ok: true };
    const result = await source.update(factoryId, patch);
    // The backend's push is the normal path; re-reading covers one that never comes.
    if (result.ok) await refresh();
    return result;
  }

  function openCreate(projectId?: string | null): void {
    createFor.value = { projectId: projectId ?? null };
  }

  function closeCreate(): void {
    createFor.value = null;
  }

  /** New factory: create it and start its manager; the factory, once it exists, is shown even if the manager failed. */
  async function create(params: CreateFactoryParams, manager: FactoryManagerLaunch): Promise<FactoryCreateResult> {
    const result = await source.create(params, manager);
    if (result.factoryId) {
      await refresh();
      select(result.factoryId);
    }
    if (result.ok) closeCreate();
    return result;
  }

  return { factories, showAll, selectedId, selected, collapsed, collapsedIds, setCollapsed, loaded, createFor, start, stop, refresh, select, toggleCollapsed, update, openCreate, closeCreate, create };
});
