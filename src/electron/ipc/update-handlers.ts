/**
 * Update IPC Handlers
 *
 * `update:check` — fetch the latest GitHub release and report whether a newer
 * build exists. Never throws: a failed fetch answers `{ update: null }` so a
 * dead network can never look like "update available" either.
 *
 * `update:listReleases` — every published release (drafts dropped, prereleases
 * marked) for the Settings version picker. Cached, ETag-revalidated and
 * rate-limit aware via ReleaseListCache; never throws — failures come back as
 * `error` next to whatever list is still known.
 *
 * `update:install` — takes a VERSION, never a URL. Main finds that version in
 * its own release list (refreshing once if it is newer than the cached list),
 * re-checks the asset URL with isRepoDownloadUrl, then downloads the installer
 * into the Helm temp dir (streamed, with `update:progress` pushed to every
 * window), writes the detached update script, spawns it, and quits. The script
 * waits for the app to exit, runs the NSIS installer with `/S`, and relaunches
 * Helm — see buildUpdateScript(). Admin only, and refused outright in dev
 * builds: what gets run here is whatever GitHub lists, so the renderer is not
 * trusted to say what to fetch or whether installing makes sense.
 *
 * `update:getMode` / `update:setMode` — the auto/manual launch-check setting.
 * The renderer decides whether to check at launch; main only persists it.
 *
 * Everything with a side effect (network, filesystem, process spawn, quit) is
 * injected through deps so the handler logic runs against fakes in tests.
 */

import { BrowserWindow, app, ipcMain, net } from 'electron';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../../utils/logger.js';
import {
  LATEST_RELEASE_API_URL,
  buildUpdateScript,
  defaultReleaseVersion,
  isRepoDownloadUrl,
  normalizeReleaseVersion,
  parseLatestRelease,
  parseReleaseList,
  type ReleaseListItem,
  type UpdateInfo,
} from '../../session/update-checker.js';
import { ReleaseListCache, type ReleaseListResult } from '../../session/release-list.js';
import type { UpdateCheckMode } from '../../config/loader.js';
import { getMainProcessAdminGuard, type AdminGuard } from './admin-guard.js';

export interface UpdateCheckResult {
  /** False in dev — the renderer only auto-prompts for a packaged app. */
  packaged: boolean;
  current: string;
  update: UpdateInfo | null;
  /** Why no check ran (sandbox, offline, GitHub error) — so `update: null` is not read as "up to date". */
  unavailable?: string;
}

export type UpdateStage = 'downloading' | 'restarting' | 'failed';

export interface UpdateProgress {
  stage: UpdateStage;
  percent: number;
  receivedBytes?: number;
  totalBytes?: number;
  error?: string;
}

/** The subset of deps tests replace; production values come from Electron. */
export interface UpdateHandlerOverrides {
  adminGuard?: AdminGuard;
  /** Absolute path of the running Helm.exe — where the script relaunches. */
  execPath?: string;
  /**
   * Helm's temp dir (app-data, never the repo tree) for installer + script.
   * Deliberately required: the dir must be the one cleanupWorkTempFiles
   * sweeps, so an unset default cannot silently drift to %TEMP%.
   */
  tempDir: string;
  /** Persistence for the auto/manual launch-check setting (ConfigLoader). */
  modeStore: {
    getUpdateCheckMode(): UpdateCheckMode;
    setUpdateCheckMode(mode: UpdateCheckMode): void;
  };
  fetchFn?: (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Response>;
  spawnFn?: (command: string, args: string[], options: { detached: boolean; stdio: 'ignore'; windowsHide: boolean }) => { unref(): void };
  /** Progress push; default broadcasts `update:progress` to every live window. */
  sendProgress?: (progress: UpdateProgress) => void;
  /** Ask the app to quit (runs the normal cleanup path). */
  quit?: () => void;
  /**
   * Sandbox mode: no network check, no download, no installer. The handlers stay
   * registered (the settings pane calls them) but answer inertly, so a sandbox
   * can never run an installer over the real install it sits beside.
   */
  disabled?: boolean;
}

export const UPDATES_DISABLED_MESSAGE = 'Updates are disabled in sandbox mode';

export function setupUpdateHandlers(overrides: UpdateHandlerOverrides): void {
  const requireAdmin = () => (overrides.adminGuard ?? getMainProcessAdminGuard()).requireAdmin();
  // A second click while an install is in flight must not re-download or,
  // worse, spawn a second quit.
  let installing = false;

  const sendProgress =
    overrides.sendProgress ??
    ((progress: UpdateProgress) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('update:progress', progress);
      }
    });

  ipcMain.handle('update:check', async (): Promise<UpdateCheckResult> => {
    const current = app.getVersion();
    if (overrides.disabled) return { packaged: false, current, update: null, unavailable: UPDATES_DISABLED_MESSAGE };
    try {
      const response = await fetchRelease(LATEST_RELEASE_API_URL, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'helm-desktop' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        logger.warn(`[Update] Release check HTTP ${response.status} — reporting no update`);
        return { packaged: app.isPackaged, current, update: null, unavailable: `Could not check for updates (GitHub HTTP ${response.status})` };
      }
      const update = parseLatestRelease(await response.json(), current);
      if (update) logger.info(`[Update] ${update.version} available (running ${current})`);
      return { packaged: app.isPackaged, current, update };
    } catch (error) {
      // Offline / rate-limited / DNS — quiet. The check is opportunistic.
      logger.warn(`[Update] Release check failed: ${error}`);
      return { packaged: app.isPackaged, current, update: null, unavailable: 'Could not check for updates (GitHub unreachable)' };
    }
  });

  ipcMain.handle('update:listReleases', async (_event, options?: unknown): Promise<ReleaseListResult> => {
    const current = app.getVersion();
    if (overrides.disabled) {
      return { packaged: false, current, releases: [], defaultVersion: null, stale: false };
    }
    const force = typeof options === 'object' && options !== null && (options as { force?: unknown }).force === true;
    const fetched = await releaseCache.get({ force });
    if (fetched.error) logger.warn(`[Update] Release list: ${fetched.error.kind} — ${fetched.error.message}`);
    const releases = fetched.payload ? parseReleaseList(fetched.payload, current) : [];
    return {
      packaged: app.isPackaged,
      current,
      releases,
      defaultVersion: defaultReleaseVersion(releases),
      stale: fetched.payload !== null && !fetched.fresh,
      ...(fetched.error ? { error: fetched.error } : {}),
    };
  });

  ipcMain.handle('update:getMode', (): UpdateCheckMode => overrides.modeStore.getUpdateCheckMode());

  ipcMain.handle('update:setMode', (_event, mode: unknown): { success: boolean; error?: string } => {
    try { requireAdmin(); } catch (error) { return { success: false, error: String(error) }; }
    if (mode !== 'auto' && mode !== 'manual') return { success: false, error: `Invalid update check mode: ${String(mode)}` };
    try {
      overrides.modeStore.setUpdateCheckMode(mode);
      return { success: true };
    } catch (error) {
      logger.error(`[Update] Failed to save check mode: ${error}`);
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle('update:install', async (_event, requested: unknown): Promise<{ success: boolean; error?: string }> => {
    if (overrides.disabled) return { success: false, error: UPDATES_DISABLED_MESSAGE };
    try { requireAdmin(); } catch (error) { return { success: false, error: String(error) }; }
    // The renderer already hides Install in dev, but main is the one that runs
    // the installer, so main decides: a dev build has no install to replace.
    if (!app.isPackaged) return { success: false, error: 'Updates can only be installed from a packaged Helm build' };
    if (installing) return { success: true };
    const version = normalizeReleaseVersion(requested);
    if (!version) return { success: false, error: 'Refused to install: not a Helm release version' };

    // Held across the lookup too, so a second click cannot start a second install.
    installing = true;
    const found = await findRelease(version);
    if ('error' in found) {
      installing = false;
      logger.warn(`[Update] Refused v${version}: ${found.error}`);
      return { success: false, error: found.error };
    }
    // Second guard: whatever the list said, only a Helm installer on our own release downloads is fetched.
    const installerUrl = found.release.installerUrl;
    if (!isRepoDownloadUrl(installerUrl)) {
      installing = false;
      return { success: false, error: 'Refused to download: not a Helm release asset' };
    }
    logger.info(`[Update] Installing v${version} (running ${app.getVersion()})`);

    try {
      const dir = overrides.tempDir;
      fs.mkdirSync(dir, { recursive: true });
      // Slash-free so a crafted URL tail can never traverse out of the dir.
      const fileName = decodeURIComponent(installerUrl.split('/').pop() ?? 'update.exe').replace(/[/\\]/g, '');
      // Prefixed so cleanupWorkTempFiles' startup sweep can reap a stranded
      // installer or script from an update that never completed.
      const installerPath = path.join(dir, `helm-update-${fileName}`);
      await download(installerUrl, installerPath);

      const scriptPath = path.join(dir, 'helm-update-run.cmd');
      fs.writeFileSync(scriptPath, buildUpdateScript(installerPath, overrides.execPath ?? process.execPath), 'utf-8');
      logger.info(`[Update] Spawning detached update script: ${scriptPath}`);

      // Detached + unref so the script survives this process quitting.
      const child = (overrides.spawnFn ?? spawn)('cmd.exe', ['/c', scriptPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();

      sendProgress({ stage: 'restarting', percent: 100 });
      // Give the renderer a beat to render the restarting toast, then quit
      // through the normal path (PTY close → recycle bin → cleanup).
      setTimeout(() => (overrides.quit ?? (() => app.quit()))(), 1000);
      return { success: true };
    } catch (error) {
      installing = false;
      const message = String(error);
      logger.error(`[Update] Install failed: ${message}`);
      sendProgress({ stage: 'failed', percent: 0, error: message });
      return { success: false, error: message };
    }
  });

  const fetchRelease = overrides.fetchFn ?? ((url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => net.fetch(url, init));

  const releaseCache = new ReleaseListCache({ fetchFn: fetchRelease });

  /**
   * The release for `version` from GitHub's list — never from the renderer.
   * A version missing from a still-fresh cached list may simply be newer than
   * it, so look once more with a forced (ETag-cheap) refresh before refusing.
   */
  async function findRelease(version: string): Promise<{ release: ReleaseListItem } | { error: string }> {
    try {
      const current = app.getVersion();
      const lookup = (payload: unknown[] | null) => (payload ? parseReleaseList(payload, current).find(r => r.version === version) : undefined);

      let fetched = await releaseCache.get();
      let release = lookup(fetched.payload);
      if (!release) {
        fetched = await releaseCache.get({ force: true });
        release = lookup(fetched.payload);
      }
      if (release) return { release };
      return {
        error: fetched.payload === null
          ? `Could not look up v${version}: ${fetched.error?.message ?? 'no release list'}`
          : `v${version} is not a published Helm release with a Windows installer`,
      };
    } catch (error) {
      return { error: `Could not look up v${version}: ${String(error)}` };
    }
  }

  async function download(url: string, destPath: string): Promise<void> {
    const response = await fetchRelease(url, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
    if (!response.body) throw new Error('Download failed: empty response body');

    const total = Number(response.headers.get('content-length')) || undefined;
    let received = 0;
    let lastPercent = -1;
    // Stream straight to disk — the installer is ~150 MB and the main
    // process hosts every PTY, so it must not buffer that in memory.
    const out = fs.createWriteStream(destPath);
    try {
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        const buf = Buffer.from(chunk);
        await new Promise<void>((resolve, reject) => {
          out.write(buf, err => (err ? reject(err) : resolve()));
        });
        received += buf.length;
        const percent = total ? Math.floor((received / total) * 100) : 0;
        if (percent > lastPercent) {
          lastPercent = percent;
          sendProgress({ stage: 'downloading', percent, receivedBytes: received, totalBytes: total });
        }
      }
      await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
    } catch (error) {
      out.destroy();
      fs.rmSync(destPath, { force: true });
      throw error;
    }
    if (total && received !== total) {
      fs.rmSync(destPath, { force: true });
      throw new Error(`Download truncated: ${received} of ${total} bytes`);
    }
  }
}
