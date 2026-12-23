// @vitest-environment jsdom

/**
 * Recycle-bin restore must bring the session back under the name it had when it
 * was closed — the bin entry carries `name`, and dropping it on the way back
 * leaves the session labelled after its cliType (pty:spawn's default).
 *
 * The restore IPC result and terminal manager are faked at their module
 * boundaries; the IPC clients are proxies over `window.helm`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecycleBinEntry } from '../src/types/recycle-bin.js';

const mockRenameTerminal = vi.fn();

vi.mock('../renderer/runtime/terminal-provider.js', () => ({
  getTerminalManager: () => ({ renameSession: mockRenameTerminal }),
}));

/** Records call order across the fakes so ordering assertions are possible. */
let callOrder: string[] = [];
let sessionRename: ReturnType<typeof vi.fn>;
let runtimeGroupReattach: ReturnType<typeof vi.fn>;
let recycleBinRestore: ReturnType<typeof vi.fn>;

function installWindow(entry: RecycleBinEntry | null): void {
  sessionRename = vi.fn(async () => { callOrder.push('rename'); return { success: true }; });
  runtimeGroupReattach = vi.fn(async () => { callOrder.push('reattach'); });
  recycleBinRestore = vi.fn(async () => { callOrder.push('restore'); return { ok: true, entry }; });

  (globalThis as typeof globalThis & { window: any }).window = {
    helm: {
      recycleBin: {
        recycleBinList: vi.fn(async () => []),
        recycleBinRestore,
        recycleBinForget: vi.fn(async () => ({ ok: true })),
        recycleBinEmpty: vi.fn(async () => ({ ok: true })),
      },
      runtimeGroups: { runtimeGroupReattach },
      sessions: { sessionRename },
      events: { onRecycleBinChanged: vi.fn() },
    },
  };
}

async function loadRestore() {
  const mod = await import('../renderer/composables/useRecycleBin.js');
  return mod.useRecycleBin().restore;
}

describe('recycle-bin restore — atomic main-process operation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    callOrder = [];
  });

  it('R2 does not issue metadata IPC when the main-process restore fails', async () => {
    installWindow(null);
    const restore = await loadRestore();

    await restore('bin-1');

    expect(sessionRename).not.toHaveBeenCalled();
    expect(runtimeGroupReattach).not.toHaveBeenCalled();
  });
});
