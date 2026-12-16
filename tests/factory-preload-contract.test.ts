import { describe, expect, it } from 'vitest';
import { PRELOAD_API_DOMAINS } from '../src/electron/preload-api-contract';
import type { FactoryBridge } from '../renderer/factory/factory-source.js';

/** Every preload method the Factory pane calls, and the domain it must live in. */
const RENDERER_FACTORY_CALLS: Record<keyof FactoryBridge, keyof typeof PRELOAD_API_DOMAINS> = {
  factoryStatus: 'factory',
  factoryUpdate: 'factory',
  factoryCreate: 'factory',
  createSessionWithRole: 'factory',
  onFactoryChanged: 'events',
};

describe('Factory pane preload contract', () => {
  it.each(Object.entries(RENDERER_FACTORY_CALLS))('%s is exposed in the %s domain', (method, domain) => {
    expect(PRELOAD_API_DOMAINS[domain] as readonly string[]).toContain(method);
  });
});
