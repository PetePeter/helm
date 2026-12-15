/**
 * useHookLoginFolders — reactive mirror of hook install state PER LOGIN FOLDER.
 *
 * A second Claude/Codex account is the same CLI under another CLAUDE_CONFIG_DIR /
 * CODEX_HOME, and it reads its hooks from there — so "hooks installed" belongs
 * to the folder. Main derives the folders from the CLI types' env and groups
 * the types that share one; this composable only holds the answer and offers
 * Install/Remove for it. Install is always keyed by (provider, folder) where the
 * folder is one main listed: the renderer never supplies a free path.
 */

import { computed, ref } from 'vue';
import { configClient } from '../ipc/clients';

export type LoginFolderStatus = 'installed' | 'outdated' | 'not-installed' | 'interpreter-missing';

export interface LoginFolderItem {
  provider: string;
  /** Provider display name, e.g. "Claude Code". */
  label: string;
  dir: string;
  isDefault: boolean;
  /** False for a folder Helm will not write hooks into (relative, UNC, a drive root) — shown, never installable. */
  installable: boolean;
  /** Why it is not installable. */
  reason?: string;
  canInject: boolean;
  status: LoginFolderStatus;
  configFile?: string;
  /** CLI types whose sessions log in here — one Install covers all of them. */
  cliTypes: Array<{ id: string; label: string }>;
}

export function useHookLoginFolders() {
  const folders = ref<LoginFolderItem[]>([]);
  const error = ref('');
  /** `provider|dir` of the folder with an install/remove in flight. */
  const busyDir = ref<string | null>(null);

  /** Second accounts: the folders the provider rows of the pane do not already cover. */
  const accountFolders = computed(() => folders.value.filter(folder => !folder.isDefault));

  const byCliType = computed(() => {
    const map = new Map<string, LoginFolderItem>();
    for (const folder of folders.value) for (const cliType of folder.cliTypes) map.set(cliType.id, folder);
    return map;
  });

  function folderOfCliType(cliTypeId: string): LoginFolderItem | undefined {
    return byCliType.value.get(cliTypeId);
  }

  /** Hooks missing or stale in a folder Helm can write to — the "Install hooks" case. */
  function needsHooks(folder: LoginFolderItem): boolean {
    return folder.installable && (folder.status === 'not-installed' || folder.status === 'outdated');
  }

  const keyOf = (folder: LoginFolderItem) => `${folder.provider}|${folder.dir}`;

  async function refresh(): Promise<void> {
    try {
      const result = await configClient.hooksGetLoginFolders();
      if (result.success) {
        folders.value = result.folders ?? [];
        error.value = '';
      } else {
        error.value = result.error ?? 'Could not read hook state per login folder';
      }
    } catch (caught) {
      error.value = `Could not read hook state per login folder: ${caught instanceof Error ? caught.message : String(caught)}`;
    }
  }

  async function run(folder: LoginFolderItem, action: 'install' | 'remove'): Promise<void> {
    busyDir.value = keyOf(folder);
    error.value = '';
    try {
      // The default folder is addressed by the provider alone; main resolves it.
      const dir = folder.isDefault ? undefined : folder.dir;
      const result = action === 'install'
        ? await configClient.hooksInstall(folder.provider, dir)
        : await configClient.hooksUninstall(folder.provider, dir);
      if (!result.success) error.value = result.error ?? (action === 'install' ? 'Install failed' : 'Remove failed');
    } catch (caught) {
      error.value = caught instanceof Error ? caught.message : String(caught);
    } finally {
      busyDir.value = null;
    }
    const failure = error.value;
    await refresh();
    // A refused action must stay visible; refresh() clears the error on a good read.
    if (failure) error.value = failure;
  }

  return {
    folders,
    accountFolders,
    error,
    busyDir,
    keyOf,
    folderOfCliType,
    needsHooks,
    refresh,
    install: (folder: LoginFolderItem) => run(folder, 'install'),
    remove: (folder: LoginFolderItem) => run(folder, 'remove'),
  };
}
