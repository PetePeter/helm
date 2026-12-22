// Sandbox activation must precede any module that resolves writable paths.
import './sandbox-bootstrap.js';
import { app, BrowserWindow, crashReporter, dialog, protocol } from 'electron';
import { join } from 'node:path';
import { configureElectronAppIdentity } from './app-identity.js';
import { defaultAppDataBase } from '../utils/app-paths.js';
import { getActiveSandbox } from '../utils/sandbox-state.js';
import { buildHelmConfigBackupRoots, ensureStartupConfigBackup } from './startup-config-backup.js';
import type { StartupConfigBackupProgress } from './startup-config-backup-types.js';
import type { StartupConfigBackupResult } from './startup-config-backup-types.js';
import { StartupGateCloseController, startRuntimeAfterGate } from './startup-gate-lifecycle.js';
import { StartupDiagnosticBuffer } from './startup-diagnostics.js';
import type { StartupDiagnosticLevel } from './startup-diagnostics.js';
import { resolveConfiguredHomeDirectory } from '../utils/helm-home-directory.js';

protocol.registerSchemesAsPrivileged([
  { scheme: 'helm-img', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: 'helm-artifact', privileges: { standard: true, secure: true } },
]);

app.commandLine.appendSwitch('enable-gamepad-extensions');
app.commandLine.appendSwitch('enable-features', 'WebGamepad');
app.commandLine.appendSwitch('disable-features', 'FluentOverlayScrollbar,OverlayScrollbar');
app.commandLine.appendSwitch('disable-gpu-sandbox');
app.commandLine.appendSwitch('disable-gpu-process-crash-limit');

const sandbox = getActiveSandbox();
if (sandbox) {
  app.setPath('appData', sandbox.appDataBase);
  app.setPath('temp', sandbox.tempDir);
  app.setPath('crashDumps', join(sandbox.dir, 'crash-dumps'));
  if (sandbox.debugPort) app.commandLine.appendSwitch('remote-debugging-port', String(sandbox.debugPort));
}

const appDataDir = sandbox ? sandbox.appDataBase : app.getPath('appData');
configureElectronAppIdentity(app, appDataDir);

if (sandbox && !app.requestSingleInstanceLock()) {
  app.exit(0);
}

let runtimeForDiagnostics: typeof import('./main-app.js') | null = null;
const startupDiagnostics = new StartupDiagnosticBuffer();

crashReporter.start({ submitURL: '', uploadToServer: false });
const previousCrash = crashReporter.getLastCrashReport();
if (previousCrash) logStartupDiagnostic('warn', `Previous native crash report: ${JSON.stringify(previousCrash)}`);
app.on('child-process-gone', (_event, details) => {
  logStartupDiagnostic('error', `Child process gone: type=${details.type}, reason=${details.reason}, exitCode=${details.exitCode}`);
});
app.setAppUserModelId(sandbox ? `com.helm.desktop.sandbox.${sandbox.name}` : 'com.helm.desktop');

let gateWindow: BrowserWindow | null = null;
let focusMainWindow: (() => void) | null = null;
let gateTask: Promise<void> | null = null;
const gateAbortController = new AbortController();
const gateCloseController = new StartupGateCloseController(
  () => gateAbortController.abort(),
  () => gateTask ?? Promise.resolve(),
  () => app.quit(),
);
let secondLaunchDuringGate = false;

if (sandbox) {
  app.on('second-instance', () => {
    if (focusMainWindow) focusMainWindow();
    else {
      secondLaunchDuringGate = true;
      gateWindow?.show();
      gateWindow?.focus();
    }
  });
}

app.whenReady().then(() => {
  gateTask = runStartupGate();
  return gateTask;
}).catch(error => {
  logStartupDiagnostic('error', `Startup failed: ${error instanceof Error ? error.message : String(error)}`);
  dialog.showErrorBox('Helm could not start', 'Helm could not finish starting. Restart Helm and try again.');
  gateCloseController.allowClose();
  app.quit();
});

async function runStartupGate(): Promise<void> {
  gateWindow = createGateWindow();
  let backupResult: StartupConfigBackupResult;
  for (;;) {
    backupResult = await ensureStartupConfigBackup({
      backupRoot: join(appDataDir, 'Helm-backups'),
      roots: () => buildHelmConfigBackupRoots({
        appDataDir,
        defaultAppDataBase: defaultAppDataBase(),
        homeDir: resolveConfiguredHomeDirectory(),
        isSandbox: sandbox !== null,
      }),
      version: app.getVersion(),
      onProgress: updateGateProgress,
      signal: gateAbortController.signal,
    });
    if (gateAbortController.signal.aborted) return;
    if (!backupResult.error) break;
    logStartupDiagnostic('error', `Config backup failed: ${backupResult.error}`);

    const choice = await dialog.showMessageBox(gateWindow ?? undefined, {
      type: 'error',
      title: 'Helm config backup failed',
      message: backupResult.userMessage ?? 'Helm could not verify its config backup. Nothing was changed.',
      detail: 'Helm has not loaded, migrated, or changed your saved data. Choose Retry after checking the file access and free disk space, or Quit Helm.',
      buttons: ['Retry', 'Quit'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (gateAbortController.signal.aborted) return;
    if (choice.response !== 0) {
      closeGateWindow();
      app.quit();
      return;
    }
  }

  if (backupResult.warning) logStartupDiagnostic('warn', backupResult.warning);
  if (gateAbortController.signal.aborted) return;
  await migrateLegacyDataAfterBackup();
  if (gateAbortController.signal.aborted) return;

  let runtime: typeof import('./main-app.js');
  try {
    runtime = await startRuntimeAfterGate(
      () => import('./main-app.js'),
      gateAbortController.signal,
      () => {
        gateWindow?.setProgressBar(-1);
        closeGateWindow();
      },
    );
  } catch (error) {
    if (gateAbortController.signal.aborted) return;
    throw error;
  }
  runtimeForDiagnostics = runtime;
  runtime.flushStartupDiagnostics(startupDiagnostics.drain());
  focusMainWindow = runtime.focusMainWindow;
  if (secondLaunchDuringGate) focusMainWindow();
}

function logStartupDiagnostic(level: StartupDiagnosticLevel, message: string): void {
  const fullMessage = `[Main] ${message}`;
  console[level === 'warn' ? 'warn' : 'error'](fullMessage);
  if (runtimeForDiagnostics) {
    runtimeForDiagnostics.flushStartupDiagnostics([{ level, message: fullMessage }]);
    return;
  }
  startupDiagnostics.push(level, fullMessage);
}

async function migrateLegacyDataAfterBackup(): Promise<void> {
  if (sandbox) return;
  const appPaths = await import('../utils/app-paths.js');
  const relocated = appPaths.migrateLegacyUserDataIfNeeded(appDataDir);
  if (relocated.length) console.info(`[Main] Relocated legacy $HOME/Helm folders: ${relocated.join(', ')}`);

  const migration = await import('./user-data-migration.js');
  migration.migrateUserDataFolder(appDataDir, app.isPackaged);
}

function createGateWindow(): BrowserWindow {
  const title = `${sandbox ? `[SANDBOX ${sandbox.name}] ` : ''}Preparing Helm`;
  const window = new BrowserWindow({
    width: 460,
    height: 190,
    frame: true,
    resizable: false,
    minimizable: true,
    maximizable: false,
    show: false,
    center: true,
    backgroundColor: '#111827',
    title,
  });
  window.setMenuBarVisibility(false);
  window.on('page-title-updated', event => {
    event.preventDefault();
    window.setTitle(title);
  });
  window.on('close', event => {
    void gateCloseController.handleWindowClose(event);
  });
  window.on('closed', () => { gateWindow = null; });
  void window.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(gateHtml())}`);
  window.once('ready-to-show', () => window.show());
  return window;
}

function gateHtml(): string {
  return '<!doctype html><meta charset="utf-8"><title>Preparing Helm</title>'
    + '<style>body{font:14px Segoe UI,Arial,sans-serif;color:#f3f4f6;background:#111827;margin:28px}'
    + 'h1{font-size:18px;font-weight:600;margin:0 0 18px}p{color:#cbd5e1;margin:12px 0}'
    + 'progress{width:100%;height:12px;accent-color:#60a5fa}</style>'
    + '<h1>Preparing Helm</h1><p id="status">Checking whether a config backup is needed…</p>'
    + '<progress id="progress" max="100" value="0"></progress>';
}

function updateGateProgress(progress: StartupConfigBackupProgress): void {
  if (!gateWindow || gateWindow.isDestroyed()) return;
  const ratio = progress.bytesTotal > 0 ? Math.min(0.99, progress.bytesDone / progress.bytesTotal) : 0;
  gateWindow.setProgressBar(progress.bytesTotal > 0 ? ratio : 2);
  const status = progress.stage === 'scan' ? 'Checking Helm config files…'
    : progress.stage === 'verify' ? 'Verifying the backup…'
      : progress.stage === 'done' ? 'Backup complete. Starting Helm…'
        : 'Backing up Helm config…';
  const script = `document.getElementById('status').textContent=${JSON.stringify(status)};`
    + `document.getElementById('progress').value=${Math.round(ratio * 100)};`;
  void gateWindow.webContents.executeJavaScript(script).catch(() => undefined);
}

function closeGateWindow(): void {
  gateCloseController.allowClose();
  if (!gateWindow || gateWindow.isDestroyed()) {
    gateWindow = null;
    return;
  }
  gateWindow.close();
  gateWindow = null;
}
