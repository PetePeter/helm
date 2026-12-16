/**
 * useGridWindow — wires one grid window together.
 *
 * Owns the glue the pure pieces cannot: the IPC subscriptions, the xterm host,
 * keeping xterms attached for exactly the sessions main has placed here, and the
 * keyboard. The rules themselves are in `grid/` and `stores/grid.ts`.
 */

import { computed, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';
import { useGridStore } from '../stores/grid.js';
import type { GridSnapshot } from '../../src/types/grid.js';
import { useAppStore } from '../stores/app.js';
import { GridTerminalHost } from '../grid/grid-terminal-host.js';
import { installGridKeyboard } from '../grid/grid-keyboard.js';
import type { HudAction } from '../grid/grid-hud-keys.js';
import { tileKeyCode, labelForCode } from '../grid/grid-hud-keys.js';
import { TerminalView } from '../terminal/terminal-view.js';
import { fitAndSyncPty } from '../terminal/fit-and-sync-pty.js';
import { useFlashAttention } from './useFlashAttention.js';
import { configClient, eventsClient, gridClient, sessionsClient, terminalClient } from '../ipc/clients.js';
import { loadStoredSessions } from '../session-store.js';
import { state } from '../state.js';
import { initConfigCache, processBindingForSession, processConfigRelease } from '../bindings.js';
import { createGridPadHandler } from '../grid/grid-pad-handler.js';
import { setPadFocusedGridId } from '../grid/pad-focus.js';
import { cliTypeWantsMouseTracking } from '../utils.js';
import { installKeyRouter, registerKeyHandler } from '../keyboard/router.js';
import { createSessionCloseKeyHandler } from '../keyboard/handlers/workspace-keys.js';
import { isKeyboardModalOpen } from '../keyboard/install.js';
import { PANE_TERMINAL } from '../dock-types.js';
import { confirmCloseSessionById } from '../screens/sessions.js';
import { useTerminalKeys } from './useTerminalKeys.js';
import { setupGamepad, teardownGamepad } from './useGamepadBootstrap.js';
import { loadRepeatConfig } from './useGamepadRepeatConfig.js';
import { useModalKeyboardBridge } from './useModalKeyboardBridge.js';

const ZOOM_TOAST_MS = 1600;
const FONT_PERSIST_MS = 500;

export function useGridWindow(areaRef: Ref<HTMLElement | null>) {
  const grid = useGridStore();
  const appStore = useAppStore();

  const parking = document.createElement('div');
  parking.setAttribute('aria-hidden', 'true');
  parking.style.cssText = 'position:fixed;left:-10000px;top:0;width:800px;height:600px;overflow:hidden;visibility:hidden';
  document.body.appendChild(parking);

  /** Last xterm size per session, for the readout in each tile. */
  const dimensions = ref<Record<string, { cols: number; rows: number }>>({});
  const bodies = new Map<string, HTMLElement>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const after = (ms: number, fn: () => void): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms);
    timers.add(timer);
    return timer;
  };

  const host = new GridTerminalHost({
    parking,
    attach: (id) => Promise.resolve(terminalClient.terminalAttach?.(id)),
    createView: (o) => new TerminalView({
      sessionId: o.sessionId,
      container: o.container,
      fontSize: o.fontSize,
      mouseTracking: o.mouseTracking,
      onData: o.onData,
      onScrollInput: o.onScrollInput,
      onResize: (cols, rows) => { dimensions.value = { ...dimensions.value, [o.sessionId]: { cols, rows } }; o.onResize(cols, rows); },
      onTitleChange: o.onTitleChange,
    }),
    mouseTrackingFor: (id) => cliTypeWantsMouseTracking(appStore.state.sessions.find(s => s.id === id)?.cliType),
    ptyWrite: (id, data) => terminalClient.ptyWrite?.(id, data),
    ptyScrollInput: (id, data) => terminalClient.ptyScrollInput?.(id, data),
    ptyResize: (id, cols, rows) => terminalClient.ptyResize?.(id, cols, rows),
    onTitleChange: (id, title) => appStore.updateSession(id, { title }),
    fitAndSync: (id, view) => {
      const cancel = fitAndSyncPty(id, view as unknown as TerminalView, (sid, cols, rows) => terminalClient.ptyResize?.(sid, cols, rows));
      const readout = after(400, () => {
        const d = view.getDimensions();
        dimensions.value = { ...dimensions.value, [id]: d };
      });
      return () => { cancel(); clearTimeout(readout); timers.delete(readout); };
    },
    fontSize: () => grid.font,
  });

  // ── Tile bodies ─────────────────────────────────────────────────────────

  /** A tile's terminal surface came on screen (or left it). */
  function registerBody(sessionId: string, el: HTMLElement | null): void {
    if (!el) {
      bodies.delete(sessionId);
      host.unmount(sessionId);
      return;
    }
    bodies.set(sessionId, el);
    if (host.has(sessionId)) host.mount(sessionId, el);
  }

  /** Keep one xterm per session main has placed in this window, no more and no less. */
  watch(() => grid.placedIds, (placed) => {
    for (const id of placed) {
      if (host.has(id)) continue;
      void host.adopt(id).then((ok) => {
        if (!ok) return;
        // The session may have left (or been taken away) while the attach was in flight.
        if (!grid.placedIds.includes(id)) { host.release(id); return; }
        const body = bodies.get(id);
        if (body) host.mount(id, body);
      });
    }
    for (const id of host.ids()) {
      if (!placed.includes(id)) {
        host.release(id);
        const { [id]: _gone, ...rest } = dimensions.value;
        dimensions.value = rest;
      }
    }
  }, { flush: 'post' });

  watch(() => grid.ownerId, (id) => host.setOwner(id));
  // Flash attention, as in the Session List: a tile pulses until the user focuses it.
  const flash = useFlashAttention();
  watch(() => grid.ownerId, (id) => { if (id) flash.clear(id); });
  watch(() => grid.font, (font) => {
    host.setFontSize(font);
    scheduleFontPersist(font);
  });

  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleFontPersist(font: number): void {
    if (persistTimer !== null) { clearTimeout(persistTimer); timers.delete(persistTimer); }
    persistTimer = after(FONT_PERSIST_MS, () => { persistTimer = null; void gridClient.gridSetFont(font); });
  }

  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  watch(() => grid.zoomToast, (toast) => {
    if (toastTimer !== null) { clearTimeout(toastTimer); timers.delete(toastTimer); toastTimer = null; }
    if (toast) toastTimer = after(ZOOM_TOAST_MS, () => { toastTimer = null; grid.dismissZoomToast(); });
  });

  // The HUD takes the keyboard off the terminal while it is up and hands it back after.
  watch(() => grid.hudOpen, (open) => {
    if (open) {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    } else if (grid.ownerId) {
      host.focus(grid.ownerId);
    }
  });

  watch(() => [grid.info?.name, grid.memberIds.length] as const, ([name, count]) => {
    if (name) document.title = `Helm · ${name} · ${count} session${count === 1 ? '' : 's'}`;
  });

  // ── Actions the tiles and chips call ────────────────────────────────────

  async function sendBack(sessionId: string): Promise<void> {
    const result = await gridClient.gridPullToMain(sessionId);
    if (!result?.success) console.warn('[Grid] Send back failed:', result?.error);
  }

  async function takeBack(sessionId: string): Promise<void> {
    const result = await gridClient.gridTakeBack(sessionId);
    if (!result?.success) console.warn('[Grid] Take back failed:', result?.error);
  }

  async function removeTile(sessionId: string): Promise<void> {
    const result = await gridClient.gridRemoveTile(sessionId);
    if (!result?.success) console.warn('[Grid] Remove tile failed:', result?.error);
  }

  function focusTile(sessionId: string): void {
    grid.focusTile(sessionId);
  }

  function applyZoom(delta: 1 | -1 | 0): void {
    if (delta === 0) grid.resetZoom();
    else grid.zoom(delta);
  }

  function applyHudAction(action: HudAction): void {
    switch (action.type) {
      case 'close': grid.closeHud(); break;
      case 'focus-tile': {
        const id = grid.view.tileIds[action.index];
        if (id === undefined) break;
        grid.closeHud();
        if (grid.inMain.has(id)) void takeBack(id);
        else focusTile(id);
        break;
      }
      case 'toggle-chip': grid.toggleChipAt(action.index); break;
      case 'page': grid.setPageBy(action.delta); break;
      case 'zoom': applyZoom(action.delta); break;
      default: break;
    }
  }

  // ── Gamepad ─────────────────────────────────────────────────────────────

  // The pad is the same Browser Gamepad API poll the main window runs; this window
  // polls it too and acts only while main reports this grid as the focused window.
  const pad = createGridPadHandler({
    grid,
    takeBack: (id) => { void takeBack(id); },
    runBinding: processBindingForSession,
    scroll: (id, direction, lines) => host.scroll(id, direction, lines),
    releaseBinding: processConfigRelease,
    modalOpen: () => isKeyboardModalOpen(),
  });

  const sessionsById = computed(() => new Map(appStore.state.sessions.map(session => [session.id, session])));

  /** Where the pad points: the focused tile (its bindings), else the cursor. Nothing until the pad has been used. */
  const padTarget = computed(() => {
    const focused = grid.ownerId ? sessionsById.value.get(grid.ownerId) : undefined;
    if (focused) return { prefix: 'Pad', name: focused.name };
    const cursor = grid.padCursor ? sessionsById.value.get(grid.padCursor) : undefined;
    return cursor ? { prefix: 'Pad cursor', name: cursor.name } : null;
  });

  // Bindings are edited in the main window, so re-read them whenever the pad comes to this one.
  watch(() => grid.padActive, (active) => { if (active) void initConfigCache(); });

  /** Letter shown on a tile while the HUD is up (null past row 3 or column 10). */
  const layoutMap = ref<ReadonlyMap<string, string> | undefined>(undefined);
  function tileLetter(index: number): string | null {
    return grid.view.maximisedId ? null : labelForCode(tileKeyCode(index, grid.view.cols), layoutMap.value);
  }

  // ── Context menu (copy / paste / session actions for the tile's terminal) ──

  function selectionOf(sessionId: string): { text: string; has: boolean } {
    return host.selectionOf(sessionId);
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────

  const unsubs: Array<() => void> = [];
  let resizeObserver: ResizeObserver | null = null;
  let uninstallKeyboard: (() => void) | null = null;
  let uninstallRouter: (() => void) | null = null;
  const routerCleanups: Array<() => void> = [];

  // Same handler registration the main window uses: Esc protection, Ctrl+V paste, key relay.
  useTerminalKeys({
    getActiveSessionId: () => grid.ownerId,
    getEscProtectionEnabled: async () => {
      try { return await configClient.configGetEscProtectionEnabled(); }
      catch { return true; }
    },
  });

  const { handler: handleModalKeyboardBridge } = useModalKeyboardBridge();

  onMounted(async () => {
    const info = await gridClient.gridGetWindowInfo();
    if (info) grid.setInfo(info);
    // The cache is keyed by CLI type, and a grid window has not loaded the list the main window did.
    try { state.cliTypes = (await configClient.configGetCliTypes()) ?? []; }
    catch (error) { console.error('[Grid] Failed to load CLI types:', error); }
    await initConfigCache();
    try {
      appStore.setSessions(await loadStoredSessions());
    } catch (error) {
      console.error('[Grid] Failed to load sessions:', error);
    }

    unsubs.push(
      eventsClient.onPtyData((sessionId: string, data: string) => host.write(sessionId, data)),
      eventsClient.onPtyExit((sessionId: string) => host.write(sessionId, '\r\n\x1b[33m[Process exited]\x1b[0m\r\n')),
      gridClient.onGridChanged((snapshot: GridSnapshot) => grid.setSnapshot(snapshot)),
      gridClient.onGridPadOwner?.((gridId: number | null) => setPadFocusedGridId(gridId)) ?? (() => {}),
      gridClient.onGridFocusTile((sessionId: string) => {
        if (grid.hidden.has(sessionId)) grid.toggleChipById(sessionId);
        focusTile(sessionId);
      }),
      eventsClient.onFlashAttention?.(({ sessionId }: { sessionId: string }) => {
        // The user is already looking at it: the focused tile of a focused grid window.
        if (sessionId === grid.ownerId && document.hasFocus()) return;
        flash.start({ sessionId });
      }) ?? (() => {}),
      eventsClient.onSessionUpdated?.((updated: any) => { if (updated?.id) appStore.upsertSession(updated); }) ?? (() => {}),
    );
    grid.setSnapshot(await gridClient.gridGetSnapshot());
    // This window may have taken focus before it could listen; ask rather than wait for the next change.
    setPadFocusedGridId((await gridClient.gridGetPadOwner?.()) ?? null);
    await loadRepeatConfig();
    setupGamepad(pad.handleButton, pad.handleRelease);

    const area = areaRef.value;
    if (area && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver((entries) => {
        const box = entries[0]?.contentRect;
        if (box) grid.setArea(box.width, box.height);
        host.scheduleFitMounted();
      });
      resizeObserver.observe(area);
      grid.setArea(area.clientWidth, area.clientHeight);
    }

    uninstallKeyboard = installGridKeyboard({
      isHudOpen: () => grid.hudOpen,
      hudContext: () => ({ cols: grid.view.cols, tileCount: grid.view.tileIds.length, chipCount: grid.memberIds.length }),
      toggleHud: () => grid.toggleHud(),
      closeHud: () => grid.closeHud(),
      zoom: applyZoom,
      onHudAction: applyHudAction,
    });

    // The router carries the one shared session-close shortcut; the dialog
    // renders in GridWindow from the same bridge state the main window uses.
    routerCleanups.push(registerKeyHandler({
      id: 'modal-stack-bridge',
      scope: 'modal',
      handle: (ctx) => handleModalKeyboardBridge(ctx.event),
    }));
    routerCleanups.push(registerKeyHandler(createSessionCloseKeyHandler(() => {
      if (grid.ownerId) confirmCloseSessionById(grid.ownerId, closeSession);
    })));
    uninstallRouter = installKeyRouter({
      getActiveSessionId: () => grid.ownerId,
      getFocusedPane: () => PANE_TERMINAL,
      isPaneVisible: () => true,
      isModalOpen: () => isKeyboardModalOpen(),
    });

    const layout = (navigator as Navigator & { keyboard?: { getLayoutMap?: () => Promise<ReadonlyMap<string, string>> } }).keyboard;
    void layout?.getLayoutMap?.().then((map) => { layoutMap.value = map; }).catch(() => undefined);
  });

  async function closeSession(sessionId: string): Promise<void> {
    const result = await sessionsClient.sessionClose(sessionId);
    if (!result?.success) console.error('[Grid] Failed to close session:', result?.error);
  }

  onBeforeUnmount(() => {
    teardownGamepad();
    setPadFocusedGridId(null);
    for (const unsub of unsubs.splice(0)) unsub();
    for (const cleanup of routerCleanups.splice(0)) cleanup();
    uninstallKeyboard?.();
    uninstallRouter?.();
    resizeObserver?.disconnect();
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    host.dispose();
    parking.remove();
  });

  return {
    grid,
    host,
    dimensions,
    sessionsById,
    padTarget,
    registerBody,
    scheduleTileFit: (sessionId: string) => host.scheduleFit(sessionId),
    sendBack, takeBack, removeTile, focusTile, closeSession,
    tileLetter,
    selectionOf,
    applyZoom,
  };
}

export type GridWindowApi = ReturnType<typeof useGridWindow>;
