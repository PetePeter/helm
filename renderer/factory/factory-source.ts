/**
 * The Factory pane's one seam to the backend: the `factory` preload domain
 * (`factoryStatus`, `factoryUpdate`, `factoryCreate`, `createSessionWithRole`) and the `factory:changed` push
 * (`onFactoryChanged`). Tests inject a fake bridge through `createFactorySource`.
 */

import type { Factory, FactoryStatus, RoleSessionParams } from '../../src/types/factory.js';
import type { CreateFactoryParams, UpdateFactoryParams } from '../../src/session/factory-manager.js';
import { eventsClient, factoryClient } from '../ipc/clients.js';

/** Fields the Settings form may change. The backend validates again. */
export type FactoryPatch = UpdateFactoryParams;

export type FactoryUpdateResult = { ok: true } | { ok: false; error: string };

/** The factory manager a new factory starts with. */
export interface FactoryManagerLaunch { cliType: string; dirPath: string; initialPrompt?: string }

/** factoryId is set whenever the factory exists, even if its manager did not start. */
export type FactoryCreateResult =
  | { ok: true; factoryId: string; roleWarning?: string }
  | { ok: false; error: string; factoryId?: string };

export interface FactorySource {
  status(): Promise<FactoryStatus>;
  /** Returns the unsubscribe function. */
  subscribe(onStatus: (status: FactoryStatus) => void): () => void;
  update(id: string, patch: FactoryPatch): Promise<FactoryUpdateResult>;
  /** Create the factory, then start its factory manager in it (session_create's path). */
  create(params: CreateFactoryParams, manager: FactoryManagerLaunch): Promise<FactoryCreateResult>;
}

/** The preload methods the pane calls; names match PRELOAD_API_DOMAINS. */
export interface FactoryBridge {
  factoryStatus(): Promise<FactoryStatus>;
  factoryUpdate(id: string, patch: FactoryPatch): Promise<unknown>;
  factoryCreate(params: CreateFactoryParams): Promise<Pick<Factory, 'id'>>;
  createSessionWithRole(params: RoleSessionParams): Promise<{ id: string; roleWarning?: string }>;
  onFactoryChanged(callback: (status: FactoryStatus) => void): () => void;
}

export const FACTORY_MANAGER_ROLE_ID = 'factory-manager';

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

    async create(params, manager) {
      let factoryId: string;
      try {
        factoryId = (await bridge.factoryCreate(params)).id;
      } catch (error) {
        return { ok: false, error: cleanBridgeError(error) };
      }
      try {
        const started = await bridge.createSessionWithRole({ ...manager, roleId: FACTORY_MANAGER_ROLE_ID, factoryId });
        return { ok: true, factoryId, ...(started.roleWarning ? { roleWarning: started.roleWarning } : {}) };
      } catch (error) {
        return { ok: false, factoryId, error: `The factory was created, but its manager did not start: ${cleanBridgeError(error)}` };
      }
    },
  };
}

/** Production source over the real preload bridge. */
export const bridgeFactorySource: FactorySource = createFactorySource({
  factoryStatus: () => factoryClient.factoryStatus(),
  factoryUpdate: (id, patch) => factoryClient.factoryUpdate(id, patch),
  factoryCreate: params => factoryClient.factoryCreate(params),
  createSessionWithRole: params => factoryClient.createSessionWithRole(params),
  onFactoryChanged: callback => eventsClient.onFactoryChanged(callback),
});
