/**
 * Electron Main Process
 *
 * Entry point for the Helm desktop application.
 * Manages window creation, IPC communication, and application lifecycle.
 */

// MUST stay the first import: it activates sandbox mode (docs/sandbox-mode.md)
// before the logger and the persistence modules compute their paths at import.
import './sandbox-bootstrap.js';
import { app, BrowserWindow, Menu, crashReporter, dialog, ipcMain, protocol } from 'electron';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { registerIPCHandlers } from './ipc/handlers.js';
import { applyNavigationPolicy } from './navigation-policy.js';
import { WindowManager } from './window-manager.js';
import { resolveWindowIconPath } from './window-icon.js';
import { buildSplashHtml } from './splash-html.js';
import { resolveSplashLogoUrl } from './splash-logo.js';
import { migrateOldPlans } from '../session/plan-migration.js';
import { migrateProjects } from '../session/project-migration.js';
import { migrateLegacyDraftStore } from '../session/draft-persistence.js';
import { migrateUserDataFolder } from './user-data-migration.js';
import { configureElectronAppIdentity } from './app-identity.js';
import { ConfigLoader } from '../config/loader.js';
import { logger } from '../utils/logger.js';
import { sweepLargeTextTempFiles } from '../session/large-text-temp-file.js';
import { getRendererHtmlPath, isPackaged, seedConfigIfNeeded, getConfigDir, getProfileConfigDir, migrateLegacyUserDataIfNeeded } from '../utils/app-paths.js';
import { registerHelmImgProtocol } from './helm-img-protocol-handler.js';
import { registerHelmArtifactProtocol } from './helm-artifact-protocol.js';
import { installComfyUiTools } from './comfyui-tool-installer.js';
import { migrateProfileConfig } from '../config/profile-config-migration.js';
import { getActiveSandbox, isServiceAllowed } from '../utils/sandbox-state.js';
import { removeSandboxRuntimeInfo, sandboxTitlePrefix } from '../utils/sandbox.js';
import { finalizeSandboxStartup, runSandboxStartupStep, seedSandboxIfRequested } from './sandbox-startup.js';
import { spawn } from 'node:child_process';
import { EXIT_WATCHDOG_MS, exitWatchdogCommand, restartApp } from './restart.js';

// Register the custom schemes as privileged BEFORE app is ready.
// standard+secure makes them behave like https for CSP/CORS; supportFetchAPI
// allows <img> and fetch() to load from helm-img inside the renderer.
// Neither sets bypassCSP: helm-artifact documents are contained BY their CSP.
protocol.registerSchemesAsPrivileged([
  { scheme: 'helm-img', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: 'helm-artifact', privileges: { standard: true, secure: true } },
]);

// Enable Chromium gamepad extensions for Bluetooth controller support
app.commandLine.appendSwitch('enable-gamepad-extensions');
app.commandLine.appendSwitch('enable-features', 'WebGamepad');
// Classic always-visible scrollbars: Windows 11 Fluent overlay bars only show on hover
app.commandLine.appendSwitch('disable-features', 'FluentOverlayScrollbar,OverlayScrollbar');
// Prevent GPU sandbox crashes on hibernate/resume
app.commandLine.appendSwitch('disable-gpu-sandbox');
// Don't kill app after repeated GPU process crashes
app.commandLine.appendSwitch('disable-gpu-process-crash-limit');

// Relocate data written by older builds that used the bare $HOME/Helm fallback
// (pre platform-aware paths) into the correct per-platform userData dir. Must run
// before configureElectronAppIdentity/seedConfigIfNeeded create the new dirs.
const sandbox = getActiveSandbox();
if (sandbox) {
  // Point every Electron-owned path at the sandbox before anything else reads one.
  app.setPath('appData', sandbox.appDataBase);
  app.setPath('temp', sandbox.tempDir);
  app.setPath('crashDumps', join(sandbox.dir, 'crash-dumps'));
  // Opt-in CDP endpoint so an agent can screenshot/drive the UI. Must precede app ready.
  if (sandbox.debugPort) app.commandLine.appendSwitch('remote-debugging-port', String(sandbox.debugPort));
}
const appDataDir = sandbox ? sandbox.appDataBase : app.getPath('appData');
// The legacy $HOME/Helm relocation moves directories; a sandbox has no legacy data
// and must never move anything on the real machine.
const relocated = sandbox ? [] : migrateLegacyUserDataIfNeeded(appDataDir);
if (relocated.length > 0) {
  logger.info(`[Migration] Relocated legacy $HOME/Helm data: ${relocated.join(', ')}`);
}

configureElectronAppIdentity(app, appDataDir);

// Its own single-instance lock (keyed by the sandbox userData), so two launches of
// the SAME sandbox dir cannot share state. The real instance takes no lock and its
// userData differs, so the two never contend.
if (sandbox && !app.requestSingleInstanceLock()) {
  logger.error(`[Sandbox] "${sandbox.name}" is already running from ${sandbox.dir}; exiting`);
  app.exit(0);
}

// Enable crash reporter to capture native crash dumps for diagnosis
crashReporter.start({
  submitURL: '',
  uploadToServer: false,
});

const previousCrash = crashReporter.getLastCrashReport();
if (previousCrash) {
  logger.error(`[Main] Previous native crash report: ${JSON.stringify(previousCrash)}`);
}

app.on('child-process-gone', (_event, details) => {
  logger.error(`[Main] Child process gone: type=${details.type}, reason=${details.reason}, exitCode=${details.exitCode}`);
});

if (sandbox) {
  // A second launch of this sandbox dir asked us to focus rather than start twice.
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  // Every window other than the main one (grid, planner, user guide) keeps its
  // own title but carries the sandbox prefix, so no window can pass for the real Helm.
  app.on('browser-window-created', (_event, win) => {
    win.on('page-title-updated', (event, title) => {
      if (win === mainWindow) return;
      event.preventDefault();
      win.setTitle(`${sandboxTitlePrefix(sandbox)} ${title}`);
    });
  });
}

// Set app identity so Windows toast notifications show our name, not "Electron".
// A sandbox gets its own id so Windows does not group its taskbar button and toasts with the real Helm.
app.setAppUserModelId(sandbox ? `com.helm.desktop.sandbox.${sandbox.name}` : 'com.helm.desktop');

const __dirname = dirname(fileURLToPath(import.meta.url));
const globalConfigDir = getConfigDir(__dirname, appDataDir);
const profileConfigDir = getProfileConfigDir('1', appDataDir);

let mainWindow: BrowserWindow | null = null;
let splashWindow: BrowserWindow | null = null;
let cleanupIPC: (() => Promise<void>) | null = null;
let startRecycleBinMaintenance: (() => void) | null = null;
let isCleaningUp = false;
let allowMainWindowClose = false;
let closeConfirmPending = false;
let windowBounds = { width: 1280, height: 800, x: undefined as number | undefined, y: undefined as number | undefined };
let mainWindowReadyToShow = false;
let rendererStartupReady = false;
let startupFallbackTimer: ReturnType<typeof setTimeout> | null = null;
const configLoader = new ConfigLoader({ profileConfigDir, globalConfigDir });
const RESTART_STARTUP_DELAY_MS = 3000;
// Upper bound on shutdown cleanup; past this we quit regardless so a wedged
// resource can never block the restart/relaunch flow.
const CLEANUP_TIMEOUT_MS = 5000;

function parseStartupDelayMs(args: string[]): number {
  const arg = args.find(value => value.startsWith('--startup-delay='));
  if (!arg) return 0;
  const parsed = Number.parseInt(arg.split('=')[1] ?? '', 10);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

const startupDelayMs = parseStartupDelayMs(process.argv);

function readWindowBounds(): void {
  windowBounds = { width: 1280, height: 800, x: undefined as number | undefined, y: undefined as number | undefined };
  try {
    const prefs = configLoader.getSidebarPrefs();
    if (prefs.width) windowBounds.width = Math.max(prefs.width, 800);
    if (prefs.height) windowBounds.height = prefs.height;
    if (prefs.x !== undefined) windowBounds.x = prefs.x;
    if (prefs.y !== undefined) windowBounds.y = prefs.y;
  } catch {
    logger.warn('[Main] Could not read window prefs, using defaults');
  }
}

function clearStartupFallbackTimer(): void {
  if (!startupFallbackTimer) return;
  clearTimeout(startupFallbackTimer);
  startupFallbackTimer = null;
}

function closeSplashWindow(): void {
  clearStartupFallbackTimer();
  if (!splashWindow || splashWindow.isDestroyed()) {
    splashWindow = null;
    return;
  }
  splashWindow.close();
  splashWindow = null;
}

function maybeShowMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!mainWindowReadyToShow || !rendererStartupReady) return;

  if (!windowBounds.x && !windowBounds.y) {
    mainWindow.maximize();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
    logger.info('[Main] Window shown');
  }
  mainWindow.focus();
  closeSplashWindow();
}

function createSplashWindow(windowIcon?: string): void {
  closeSplashWindow();
  const splashLogoUrl = resolveSplashLogoUrl({
    appPath: app.getAppPath(),
    baseDir: __dirname,
  });

  splashWindow = new BrowserWindow({
    width: 460,
    height: 320,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    movable: false,
    fullscreenable: false,
    show: false,
    center: true,
    skipTaskbar: true,
    backgroundColor: '#0a0a0a',
    alwaysOnTop: true,
    icon: windowIcon,
  });

  splashWindow.setMenuBarVisibility(false);
  void splashWindow.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(buildSplashHtml(app.getVersion(), splashLogoUrl))}`);
  splashWindow.once('ready-to-show', () => splashWindow?.show());
  splashWindow.on('closed', () => {
    splashWindow = null;
  });
}

/**
 * Create the main application window.
 *
 * Now a maximised desktop app (no longer a sidebar) so embedded
 * terminals have room to render.  Window bounds are persisted and
 * restored on next launch.
 */
function createWindow(): void {
  const preloadPath = join(__dirname, 'preload.cjs');
  logger.debug(`[Main] Preload path: ${preloadPath}`);

  readWindowBounds();
  mainWindowReadyToShow = false;
  rendererStartupReady = false;

  const windowIcon = resolveWindowIconPath(__dirname);
  createSplashWindow(windowIcon);

  mainWindow = new BrowserWindow({
    width: windowBounds.width,
    height: windowBounds.height,
    x: windowBounds.x,
    y: windowBounds.y,
    minWidth: 640,
    minHeight: 400,
    frame: true,
    resizable: true,
    backgroundColor: '#0a0a0a',
    show: false,
    icon: windowIcon,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // Required: preload needs Node.js APIs for contextBridge IPC
    },
    title: `${sandbox ? `${sandboxTitlePrefix(sandbox)} ` : ''}Helm — steer your fleet of agents v${app.getVersion()}`,
  });

  mainWindow.once('show', () => startRecycleBinMaintenance?.());

  // Confine this privileged window to its own app content (deny remote navigation).
  applyNavigationPolicy(mainWindow);

  // Load the renderer HTML (__dirname-relative, works inside asar)
  const rendererPath = getRendererHtmlPath(__dirname);
  mainWindow.loadFile(rendererPath);

  // Keep our BrowserWindow title (prevents HTML <title> from overriding it)
  mainWindow.on('page-title-updated', (e) => e.preventDefault());

  // Wait for both Chromium paint readiness and renderer bootstrap readiness.
  mainWindow.once('ready-to-show', () => {
    mainWindowReadyToShow = true;
    maybeShowMainWindow();
  });

  // Preload check
  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow?.webContents.executeJavaScript('typeof window.gamepadCli')
      .then(result => logger.debug(`[Main] Preload check: window.gamepadCli is ${result}`))
      .catch(err => logger.error(`[Main] Preload check failed: ${err}`));
  });

  // Log renderer console output
  // TRACE: forward ALL renderer console logs for pipeline debugging
  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    logger.info(`[WebContents:${level}] ${message} (${sourceId}:${line})`);
  });

  // Renderer crash recovery — Chromium GPU process often crashes on hibernate resume
  let lastReloadTime = 0;
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    logger.error(`[Main] Render process gone: reason=${details.reason}, exitCode=${details.exitCode}`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      const now = Date.now();
      if (now - lastReloadTime < 5000) {
        logger.error('[Main] Renderer crashing in a loop — not reloading again');
        return;
      }
      lastReloadTime = now;
      logger.info('[Main] Attempting renderer reload after crash');
      // Only the renderer restarts: the window itself stays ready-to-show, and its 'ready-to-show'
      // (a once-only event) will not fire again, so resetting that flag left the splash up forever.
      rendererStartupReady = false;
      createSplashWindow(windowIcon);
      mainWindow.webContents.reload();
    }
  });

  mainWindow.webContents.on('unresponsive', () => {
    logger.warn('[Main] Renderer became unresponsive');
  });

  mainWindow.webContents.on('responsive', () => {
    logger.info('[Main] Renderer became responsive again');
  });

  // DevTools — only open via Ctrl+Shift+I (not auto-opened)
  // if (process.env.NODE_ENV !== 'production' && !app.isPackaged) {
  //   mainWindow.webContents.openDevTools();
  // }

  // Persist window bounds on resize/move (debounced)
  let boundsTimer: ReturnType<typeof setTimeout> | null = null;
  const persistBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMaximized()) return;
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const bounds = mainWindow.getBounds();
      try {
        configLoader.setSidebarPrefs({ width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y });
      } catch { /* config may not be ready */ }
    }, 500);
  };
  mainWindow.on('resize', persistBounds);
  mainWindow.on('move', persistBounds);

  mainWindow.on('close', (event) => {
    if (allowMainWindowClose || isCleaningUp) return;
    event.preventDefault();

    if (closeConfirmPending) {
      mainWindow?.focus();
      return;
    }

    closeConfirmPending = true;
    mainWindow?.show();
    mainWindow?.focus();
    mainWindow?.webContents.send('app:close-request');
  });

  mainWindow.on('closed', () => {
    allowMainWindowClose = false;
    closeConfirmPending = false;
    clearStartupFallbackTimer();
    closeSplashWindow();
    mainWindow = null;
    mainWindowReadyToShow = false;
    rendererStartupReady = false;
    logger.info('[Main] Window closed');
  });

  clearStartupFallbackTimer();
  startupFallbackTimer = setTimeout(() => {
    logger.warn('[Main] Renderer startup-ready signal timed out; showing main window anyway');
    rendererStartupReady = true;
    maybeShowMainWindow();
  }, 15000);

  logger.info(`[Main] Window created (${windowBounds.width}x${windowBounds.height})`);
}

/**
 * Application lifecycle - Ready
 */
app.whenReady().then(async () => {
  logger.info('[Main] App ready');
  logger.info(`[Main] Crash dumps directory: ${app.getPath('crashDumps')}`);

  try {
    // Writes into %LOCALAPPDATA%\Helm\tools — outside any sandbox dir — so it stays off.
    const installedTools = !isServiceAllowed('comfyui') ? [] : installComfyUiTools({
      platform: process.platform,
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
      localAppData: process.env.LOCALAPPDATA,
    });
    if (installedTools.length > 0) {
      logger.info(`[Main] Installed ComfyUI tools: ${installedTools.join(', ')}`);
    }
  } catch (error) {
    logger.error(`[Main] Could not install bundled ComfyUI tools: ${error}`);
  }

  // Migrate user data folder from old name to new name (packaged builds only)
  // Skipped in a sandbox: it renames folders under the real %APPDATA%.
  if (!sandbox) migrateUserDataFolder(process.env.APPDATA || process.env.HOME || '.', app.isPackaged);

  // Recipients are not asked to delete large-text files (a worktree-confined CLI cannot): Helm reaps them past their TTL.
  const sweepLargeText = (): void => {
    try {
      const deleted = sweepLargeTextTempFiles();
      if (deleted) logger.info(`[Main] Swept ${deleted} stale large-text temp file(s)`);
    } catch (error) {
      logger.warn(`[Main] Large-text temp sweep failed: ${error}`);
    }
  };
  sweepLargeText();
  setInterval(sweepLargeText, 60 * 60 * 1000).unref();

  // A failed sandbox step must not leave a half-started instance holding the lock: say so, release it, quit.
  const abortSandboxStartup = (label: string, error: unknown): void => {
    logger.error(`[Main] Sandbox startup step "${label}" failed; refusing to run without isolation: ${error}`);
    dialog.showErrorBox('Sandbox failed to start', `Step "${label}" failed:\n\n${error instanceof Error ? error.message : String(error)}`);
    app.releaseSingleInstanceLock();
    app.exit(2);
  };

  // Copy the real settings in first, so the bundled-default seeding below only fills gaps.
  if (sandbox && !await runSandboxStartupStep('seed', () => seedSandboxIfRequested(sandbox), abortSandboxStartup)) return;

  // Move legacy user state before seeding or loading either config root.
  try {
    await migrateProfileConfig({ globalConfigDir, profileConfigDir });
  } catch (error) {
    logger.error(`[Main] Profile config migration failed; startup stopped: ${error}`);
    app.quit();
    return;
  }

  // Seed shared and profile defaults independently after migration succeeds.
  const bundled = isPackaged(__dirname)
    ? join(__dirname, '..', 'config')
    : join(process.cwd(), 'src', 'config');
  seedConfigIfNeeded(bundled, globalConfigDir, {
    exclude: ['cli-types.yaml', 'scheduled-tasks.yaml', 'sessions.yaml', 'skills.yaml', 'skill-analytics.json'],
  });
  seedConfigIfNeeded(bundled, profileConfigDir, {
    include: ['cli-types.yaml', 'scheduled-tasks.yaml', 'sessions.yaml', 'skills.yaml', 'skill-analytics.json'],
  });
  migrateLegacyDraftStore(profileConfigDir);

  // Isolation policy last, so neither a seeded nor a bundled settings file can win:
  // own MCP port + token, opt-in services off, one scratch project.
  if (sandbox && !await runSandboxStartupStep('finalize', () => finalizeSandboxStartup(sandbox, {
    globalConfigDir,
    profileConfigDir,
    userData: app.getPath('userData'),
    appVersion: app.getVersion(),
  }), abortSandboxStartup)) return;

  // Migrate monolithic plans.yaml → individual files if still present
  try {
    const r = migrateOldPlans(profileConfigDir);
    if (r.migratedPlans > 0 || r.migratedDeps > 0) {
      logger.info(`[Main] Plan migration: ${r.migratedPlans} plan(s), ${r.migratedDeps} dep(s)`);
    }
  } catch (err) {
    logger.error(`[Main] Plan migration failed: ${err}`);
  }

  try {
    const r = migrateProjects(profileConfigDir);
    if (r.migratedProjects > 0 || r.updatedPlans > 0 || r.updatedSequences > 0 || r.updatedSessions > 0) {
      logger.info(`[Main] Project migration: ${r.migratedProjects} project(s), ${r.updatedPlans} plan(s), ${r.updatedSequences} sequence(s), ${r.updatedSessions} session(s)`);
    }
  } catch (err) {
    logger.error(`[Main] Project migration failed: ${err}`);
  }

  // Register IPC handlers (passes __dirname for temp file cleanup on startup)
  const ipc = registerIPCHandlers(__dirname, configLoader, { startupDelayMs });
  cleanupIPC = ipc.cleanup;
  startRecycleBinMaintenance = ipc.startRecycleBinMaintenance;
  const windowManager = ipc.windowManager;
  ipc.helmControlService.on('restart-requested', () => {
    logger.info('[Main] Restart requested - relaunching with startup delay');
    restartApp(app, {
      argv: process.argv,
      startupDelayMs: RESTART_STARTUP_DELAY_MS,
      // Only a sandbox takes the lock (see above); the real instance never has one to release.
      holdsSingleInstanceLock: sandbox !== null,
      armExitWatchdog: () => {
        try {
          const { command, args, env } = exitWatchdogCommand(process.execPath, process.pid, EXIT_WATCHDOG_MS);
          spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ...env } }).unref();
        } catch (err) {
          logger.warn(`[Main] Exit watchdog not armed: ${err}`);
        }
      },
    });
  });

  // Start watching for incoming plan files from CLIs
  ipc.incomingWatcher.start();

  // Remove default application menu (no File/Edit/View/Window/Help needed)
  Menu.setApplicationMenu(null);

  // Register helm-img:// handler so the renderer can load local image files
  // without loosening webSecurity or file:// access.
  registerHelmImgProtocol(protocol);

  // Register helm-artifact:// so HTML artifacts render as their own isolated
  // document with an authoritative CSP header (srcdoc would inherit the
  // renderer's stricter policy and silently block artifact scripts). The
  // bundled mermaid is served from the same scheme so artifact diagrams need
  // no network egress.
  registerHelmArtifactProtocol(protocol, join(__dirname, 'assets', 'mermaid.min.js'));

  // Create main window
  createWindow();

  // Register main window with WindowManager
  if (mainWindow) {
    windowManager.setMainWindow(mainWindow);
  }

  // Handle macOS dock behavior
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

ipcMain.on('app:startupReady', (event) => {
  const senderWin = BrowserWindow.fromWebContents(event.sender);
  if (!senderWin || senderWin.isDestroyed()) return;

  rendererStartupReady = true;
  logger.info('[Main] Renderer signaled startup ready');
  maybeShowMainWindow();
});

ipcMain.on('app:close-confirm-response', (_event, confirmed: boolean) => {
  closeConfirmPending = false;
  if (!confirmed || !mainWindow || mainWindow.isDestroyed()) return;

  allowMainWindowClose = true;
  mainWindow.close();
});

/**
 * Application lifecycle - All windows closed
 */
app.on('window-all-closed', () => {
  logger.info('[Main] All windows closed');

  // On macOS, don't quit the app
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

/**
 * Application lifecycle - Before quit
 */
app.on('before-quit', (event) => {
  // Nothing to await — let the default quit proceed.
  if (!cleanupIPC) return;

  // Re-entrancy guard: once cleanup is running we must not start it again. The
  // first pass prevents the quit, awaits a clean shutdown (notably releasing the
  // fixed MCP port so the relaunched instance can bind it), then exits for real.
  if (isCleaningUp) return;
  isCleaningUp = true;
  event.preventDefault();

  logger.info('[Main] App quitting — running cleanup before exit');
  closeSplashWindow();

  const cleanup = cleanupIPC;
  cleanupIPC = null;
  // Never let a wedged resource block quit/relaunch — cap the wait, then proceed.
  const cleanupWithTimeout = Promise.race([
    cleanup(),
    new Promise<void>(resolve => setTimeout(() => {
      logger.warn('[Main] Cleanup timed out — quitting anyway');
      resolve();
    }, CLEANUP_TIMEOUT_MS)),
  ]);
  void cleanupWithTimeout
    .catch((error) => logger.error(`[Main] Cleanup failed during quit: ${error}`))
    .finally(() => {
      // Re-issue quit; the guard above now lets the default proceed, emitting
      // will-quit/quit so a pending app.relaunch() is honored.
      logger.info('[Main] Cleanup complete — quitting');
      app.quit();
    });
});

/**
 * Application lifecycle - Will quit
 */
app.on('will-quit', (event) => {
  logger.info('[Main] App will quit');
  if (sandbox) removeSandboxRuntimeInfo(sandbox, process.pid);

  // Prevent default quit to allow cleanup
  // event.preventDefault();

  // Cleanup will be handled by before-quit
});

/**
 * Handle uncaught errors
 */
process.on('uncaughtException', (error) => {
  logger.error(`[Main] Uncaught exception: ${error.stack || error}`);
  // Don't exit — try to keep the app alive
});

process.on('unhandledRejection', (reason) => {
  logger.error(`[Main] Unhandled rejection: ${reason}`);
  // Don't exit — try to keep the app alive
});

/**
 * Export for testing
 */
export { mainWindow };
