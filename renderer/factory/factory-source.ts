/**
 * The Factory pane's one seam to the backend: the `factory` preload domain
 * (`factoryStatus`, `factoryUpdate`) and the `factory:changed` push
 * (`onFactoryChanged`). Tests inject a fake bridge through `createFactorySource`.
 */

import type { FactoryStatus } from '../../src/types/factory.js';
import type { UpdateFactoryParams } from '../../src/session/factory-manager.js';
import { eventsClient, factoryClient } from '../ipc/clients.js';

/** Fields the Settings form may change. The backend validates again. */
export type FactoryPatch = UpdateFactoryParams;

export type FactoryUpdateResult = { ok: true } | { ok: false; error: string };

export interface FactorySource {
  status(): Promise<FactoryStatus>;
  /** Returns the unsubscribe function. */
  subscribe(onStatus: (status: FactoryStatus) => void): () => void;
  update(id: string, patch: FactoryPatch): Promise<FactoryUpdateResult>;
}

/** The preload methods the pane calls; names match PRELOAD_API_DOMAINS. */
export interface FactoryBridge {
  factoryStatus(): Promise<FactoryStatus>;
  factoryUpdate(id: string, patch: FactoryPatch): Promise<unknown>;
  onFactoryChanged(callback: (status: FactoryStatus) => void): () => void;
}

export const EMPTY_FACTORY_STATUS: FactoryStatus = Object.freeze({ factories: [] }) as FactoryStatus;

/**
 * Electron prefixes a handler's rejection with "Error invoking remote method
 * '<channel>': Error: ". That is transport noise; the user needs the reason.
 */
export function cleanBridgeError(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  for (;;) {
    const stripped = message.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^Error:\s*/, '');
    if (stripped === message) break;
    message = stripped;
  }
  return message.trim() || 'The factory rejected the change.';
}

export function createFactorySource(bridge: FactoryBridge): FactorySource {
  return {
    async status() {
      try {
        return await bridge.factoryStatus();
      } catch (error) {
        console.warn('[Factory] factoryStatus failed:', error);
        return EMPTY_FACTORY_STATUS;
      }
    },

    subscribe(onStatus) {
      let active = true;
      const unsubscribe = bridge.onFactoryChanged(status => { if (active) onStatus(status); });
      return () => {
        active = false;
        unsubscribe();
      };
    },

    async update(id, patch) {
      try {
        await bridge.factoryUpdate(id, patch);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: cleanBridgeError(error) };
      }
    },
  };
}

/** Production source over the real preload bridge. */
export const bridgeFactorySource: FactorySource = createFactorySource({
  factoryStatus: () => factoryClient.factoryStatus(),
  factoryUpdate: (id, patch) => factoryClient.factoryUpdate(id, patch),
  onFactoryChanged: callback => eventsClient.onFactoryChanged(callback),
});
