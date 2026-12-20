import { BrowserWindow } from 'electron';
import { marked } from 'marked';
import type { WalkthroughStep } from '../types/walkthrough.js';

// A separate, ephemeral partition, no preload, no scripts or network. Never
// capture the user's desktop or change the walkthrough's frozen/frame state.
export async function snapshotWalkthrough(content: NonNullable<WalkthroughStep['content']>) {
  const body = content.format === 'md' ? marked.parse(content.body, { async: false }) : content.body;
  const doc = `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
    <style>body{background:white;color:#20232a;font:24px/1.45 system-ui;padding:24px;overflow-wrap:anywhere}img{max-width:100%}pre{white-space:pre-wrap}</style>${body}`;
  const win = new BrowserWindow({
    show: false, width: 1080, height: 1440, useContentSize: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
      javascript: false, partition: 'walkthrough-snapshot', offscreen: true },
  });
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    await win.loadURL('data:text/html;charset=utf-8;base64,' + Buffer.from(doc).toString('base64'));
    return await win.webContents.capturePage();
  } finally {
    win.destroy();
  }
}
