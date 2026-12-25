/** Shows that Helm is moving session files before it starts (docs/session-temp-folder.md). Appears only when that happens. */
import { BrowserWindow } from 'electron';

const HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Helm</title><style>
  :root { color-scheme: dark; font-family: "Segoe UI", Arial, sans-serif; }
  body { margin: 0; height: 100vh; overflow: hidden; display: grid; align-content: center; gap: 12px; padding: 0 28px; box-sizing: border-box; background: #0a0a0a; color: #eeeeee; font-size: 14px; }
  progress { width: 100%; accent-color: #ccff00; }
  small { color: #9a9a9a; font-size: 12px; }
</style></head><body><span>Moving session files…</span><progress max="1" value="0"></progress><small id="amount"></small></body></html>`;

export function createSessionTempMoveWindow(icon?: string): { progress(doneBytes: number, totalBytes: number): void; close(): void } {
  let window: BrowserWindow | null = null;
  let shownAt = 0;
  return {
    progress(done, total) {
      if (!window) {
        window = new BrowserWindow({
          width: 420, height: 150, frame: false, resizable: false, minimizable: false, maximizable: false, closable: false,
          center: true, backgroundColor: '#0a0a0a', icon,
        });
        window.setMenuBarVisibility(false);
        void window.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(HTML)}`);
      }
      if (window.isDestroyed() || (Date.now() - shownAt < 200 && done < total)) return;
      shownAt = Date.now();
      const megabytes = (bytes: number) => Math.round(bytes / 1024 / 1024);
      const text = `${megabytes(done)} of ${megabytes(total)} MB`;
      void window.webContents.executeJavaScript(
        `document.querySelector('progress').value = ${total ? done / total : 1}; document.getElementById('amount').textContent = ${JSON.stringify(text)};`,
      ).catch(() => undefined);
    },
    close() {
      if (window && !window.isDestroyed()) window.destroy();
      window = null;
    },
  };
}
