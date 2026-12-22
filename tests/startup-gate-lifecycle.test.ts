import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  StartupGateCloseController,
  startRuntimeAfterGate,
} from '../src/electron/startup-gate-lifecycle.js';
import {
  StartupDiagnosticBuffer,
  writeStartupDiagnostics,
} from '../src/electron/startup-diagnostics.js';
import { cleanElectronBuildOutput } from '../scripts/clean-electron-build-output.mjs';

const tempDirs: string[] = [];

function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), 'helm-startup-gate-'));
  tempDirs.push(path);
  return path;
}

function closeEvent(): { prevented: boolean; preventDefault(): void } {
  return {
    prevented: false,
    preventDefault() { this.prevented = true; },
  };
}

afterEach(() => {
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('startup gate lifecycle', () => {
  it('keeps the gate open until the runtime creates its startup window', async () => {
    let markRuntimeWindowReady!: () => void;
    const windowReady = new Promise<void>(resolve => { markRuntimeWindowReady = resolve; });
    const gate = new AbortController();
    const runtime = { waitForStartupWindow: () => windowReady };
    let closed = false;

    const startup = startRuntimeAfterGate(async () => runtime, gate.signal, () => { closed = true; });
    await Promise.resolve();

    expect(closed).toBe(false);
    markRuntimeWindowReady();
    await startup;

    expect(closed).toBe(true);
  });

  it('allows a cancelled backup to finish cleanup before quitting and permits the final close', async () => {
    let finishGate!: () => void;
    const gateStopped = new Promise<void>(resolve => { finishGate = resolve; });
    let cancelCount = 0;
    let quitCount = 0;
    const controller = new StartupGateCloseController(
      () => { cancelCount++; },
      () => gateStopped,
      () => { quitCount++; },
    );
    const firstClose = closeEvent();
    const shutdown = controller.handleWindowClose(firstClose);

    expect(firstClose.prevented).toBe(true);
    expect(cancelCount).toBe(1);
    expect(quitCount).toBe(0);
    const duplicateClose = closeEvent();
    controller.handleWindowClose(duplicateClose);
    expect(duplicateClose.prevented).toBe(true);
    expect(cancelCount).toBe(1);

    finishGate();
    await shutdown;
    expect(quitCount).toBe(1);
    const finalClose = closeEvent();
    controller.handleWindowClose(finalClose);
    expect(finalClose.prevented).toBe(false);
  });

  it('queues early backup and crash diagnostics for the runtime logger exactly once', () => {
    const buffer = new StartupDiagnosticBuffer();
    const calls: string[] = [];
    buffer.push('error', 'Config backup failed');
    buffer.push('warn', 'Previous native crash report found');

    writeStartupDiagnostics(buffer.drain(), {
      warn: message => calls.push(`warn:${message}`),
      error: message => calls.push(`error:${message}`),
    });
    writeStartupDiagnostics(buffer.drain(), {
      warn: message => calls.push(`warn:${message}`),
      error: message => calls.push(`error:${message}`),
    });

    expect(calls).toEqual([
      'error:Config backup failed',
      'warn:Previous native crash report found',
    ]);
  });

  it('removes only generated Electron JavaScript outputs, preserving preload, assets, and other files', async () => {
    const distElectron = join(tempDir(), 'dist-electron');
    const chunks = join(distElectron, 'chunks');
    const assets = join(distElectron, 'assets');
    mkdirSync(chunks, { recursive: true });
    mkdirSync(assets, { recursive: true });
    for (const path of [
      join(distElectron, 'main.js'),
      join(distElectron, 'main.js.map'),
      join(distElectron, 'main-app-AB12CD34.js'),
      join(distElectron, 'chunk-12AB34CD.js.map'),
      join(distElectron, 'app-paths-AB12CD34.js'),
      join(distElectron, 'user-data-migration-AB12CD34.js.map'),
      join(chunks, 'main-app-AB12CD34.js'),
      join(chunks, 'local-helper.js'),
      join(chunks, 'app-paths-AB12CD34.js'),
      join(distElectron, 'preload.cjs'),
      join(distElectron, 'custom.js'),
      join(assets, 'mermaid.min.js'),
    ]) {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, path);
    }

    await cleanElectronBuildOutput(distElectron);

    expect(existsSync(join(distElectron, 'main.js'))).toBe(false);
    expect(existsSync(join(distElectron, 'main.js.map'))).toBe(false);
    expect(existsSync(join(distElectron, 'main-app-AB12CD34.js'))).toBe(false);
    expect(existsSync(join(distElectron, 'chunk-12AB34CD.js.map'))).toBe(false);
    expect(existsSync(join(distElectron, 'app-paths-AB12CD34.js'))).toBe(false);
    expect(existsSync(join(distElectron, 'user-data-migration-AB12CD34.js.map'))).toBe(false);
    expect(existsSync(join(chunks, 'main-app-AB12CD34.js'))).toBe(false);
    expect(existsSync(join(chunks, 'app-paths-AB12CD34.js'))).toBe(false);
    expect(existsSync(join(chunks, 'local-helper.js'))).toBe(true);
    expect(existsSync(join(distElectron, 'preload.cjs'))).toBe(true);
    expect(existsSync(join(distElectron, 'custom.js'))).toBe(true);
    expect(existsSync(join(assets, 'mermaid.min.js'))).toBe(true);
  });
});
