/**
 * Factory pane identity.
 *
 * One pane shows one factory at a time. The id is namespaced (`factory:main`)
 * because a persisted layout can name the pane before the first status arrives,
 * and the dock only accepts such an id when it is namespaced.
 */

import type { FactoryNode } from '../../src/types/factory.js';

export const PANE_FACTORY = 'factory:main';

/** The tab title while New factory is open and no factory exists yet. */
export const NEW_FACTORY_TITLE = '🏭 New factory';

/** The tab title: "🏭 <name>", or a generic one before any factory is known. */
export function factoryPaneTitle(factory: FactoryNode | undefined): string {
  return factory ? `🏭 ${factory.name}` : '🏭 Factory';
}
