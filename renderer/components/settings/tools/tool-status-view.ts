/**
 * The Tools page status box and Hooks & safety card: what one tool's login folder says
 * about Helm's hooks, as the words and the one action to offer. The state per folder is
 * read in main (hooks:getLoginFolders); this picks the tool's folder and phrases it.
 */
import type { LoginFolderItem } from '../../../composables/useHookLoginFolders.js';

export type ToolKind = 'cli' | 'api' | 'comfyui';
export type ToolHookState = 'installed' | 'outdated' | 'not-installed' | 'interpreter-missing' | 'not-installable' | 'unmapped' | 'not-applicable';

export interface ToolHookView {
  state: ToolHookState;
  label: string;
  /** The folder and who else uses it, or why nothing applies. */
  detail: string;
  /** The button the status box and card offer; null = none. */
  action: 'install' | 'update' | 'remove' | null;
  /** The folder to act on (absent when there is nothing to install into). */
  folder?: LoginFolderItem;
  /** Counts toward the Hooks & safety tab's warning badge. */
  warns: boolean;
}

export function toolHookView(toolKey: string, kind: ToolKind, provider: string, folders: readonly LoginFolderItem[]): ToolHookView {
  if (kind !== 'cli') return { state: 'not-applicable', label: 'Not applicable', detail: kind === 'api' ? 'API tool: Helm hosts the loop, nothing to hook' : 'ComfyUI: no CLI, nothing to hook', action: null, warns: false };
  if (!provider) return { state: 'unmapped', label: 'Not applicable', detail: 'No provider is set, so hooks, injections, quota and role enforcement are off for this tool.', action: null, warns: false };
  const folder = folders.find(item => item.cliTypes.some(cli => cli.id === toolKey));
  if (!folder) return { state: 'not-installed', label: 'Unknown', detail: 'Hook state could not be read for this tool.', action: null, warns: false };
  const others = folder.cliTypes.filter(cli => cli.id !== toolKey).map(cli => cli.label);
  const where = `in ${folder.dir}${others.length ? ` · also used by ${others.join(', ')}` : ''}`;
  if (!folder.installable) return { state: 'not-installable', label: 'Not installable', detail: folder.reason ?? `Helm does not write hooks into ${folder.dir}`, action: null, folder, warns: true };
  switch (folder.status) {
    case 'installed': return { state: 'installed', label: 'Installed', detail: where, action: 'remove', folder, warns: false };
    case 'outdated': return { state: 'outdated', label: 'Update available', detail: where, action: 'update', folder, warns: true };
    case 'interpreter-missing': return { state: 'interpreter-missing', label: 'Python not found', detail: 'Install is disabled until a Python interpreter exists (python.org or the Microsoft Store). Reload the page afterwards.', action: null, folder, warns: true };
    default: return { state: 'not-installed', label: 'Not installed', detail: where, action: 'install', folder, warns: true };
  }
}
