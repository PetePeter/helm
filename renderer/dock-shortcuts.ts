import { getPaneDescriptor, listProfilePanes, type DockProfileId, type PaneId } from './dock-types.js';

/**
 * Global workspace shortcuts. Ctrl is accepted on Windows/Linux and Meta on
 * macOS. Each letter names exactly one pane (pinned by a test) — a repeat
 * press collapses that pane rather than cycling to another.
 */
export function getDockShortcutPane(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>,
  profile: DockProfileId = 'main',
): PaneId | null {
  if (!event.shiftKey || event.altKey || !(event.ctrlKey || event.metaKey)) return null;
  const key = event.key.toLowerCase();
  return listProfilePanes(profile).find(pane => pane.shortcut === key)?.id ?? null;
}

export function paneShortcutHint(id: PaneId): string {
  const key = getPaneDescriptor(id)?.shortcut;
  return key ? `Ctrl+Shift+${key.toUpperCase()}` : '';
}
