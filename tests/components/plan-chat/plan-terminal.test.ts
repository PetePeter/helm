/**
 * A session's terminal inside the plan editor: the real editor, terminal pane and TerminalManager. Only xterm's
 * drawing surface and the main process are fakes.
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

/** Columns a terminal gets in the main pane; in the plan it is narrower. */
let paneCols = 120;
const PLAN_COLS = 70;

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80; rows = 24; options = {}; modes = { bracketedPasteMode: false };
    buffer = { active: { type: 'normal' } };
    parser = { registerCsiHandler: () => ({ dispose() {} }) };
    textarea = document.createElement('textarea');
    screen = document.createElement('div');
    private input = (_data: string) => {};
    private resized = (_size: { cols: number; rows: number }) => {};
    private keyFilter = (_event: KeyboardEvent) => true;
    loadAddon(addon: { activate?: (terminal: unknown) => void }) { addon.activate?.(this); }
    open(parent: HTMLElement) {
      const root = document.createElement('div');
      root.className = 'xterm';
      root.append(this.screen, this.textarea);
      parent.append(root);
      this.textarea.addEventListener('keydown', (event) => { if (this.keyFilter(event)) this.input(event.key); });
    }
    write(data: string, done?: () => void) { this.screen.textContent += data; done?.(); }
    resize(cols: number, rows: number) {
      if (cols === this.cols && rows === this.rows) return;
      this.cols = cols; this.rows = rows;
      this.resized({ cols, rows });
    }
    onData(callback: (data: string) => void) { this.input = callback; }
    onResize(callback: (size: { cols: number; rows: number }) => void) { this.resized = callback; }
    onTitleChange() {}
    attachCustomKeyEventHandler(filter: (event: KeyboardEvent) => boolean) { this.keyFilter = filter; }
    attachCustomWheelEventHandler() {}
    focus() { this.textarea.focus(); }
    blur() { this.textarea.blur(); }
    refresh() {}
    hasSelection() { return false; }
    getSelection() { return ''; }
    dispose() { this.textarea.parentElement?.remove(); }
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    private terminal!: { textarea: HTMLElement; resize(cols: number, rows: number): void };
    activate(terminal: never) { this.terminal = terminal; }
    fit() { this.terminal.resize(this.terminal.textarea.closest('.plan-conversation') ? PLAN_COLS : paneCols, 30); }
  },
}));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
vi.mock('@xterm/addon-search', () => ({ SearchAddon: class {} }));

import ItemEditor from '../../../renderer/components/panels/ItemEditor.vue';
import { installDockKeyRouter } from '../../../renderer/keyboard/install.js';
import { setTerminalManager } from '../../../renderer/runtime/terminal-provider.js';
import { state } from '../../../renderer/state.js';
import { setItemEditorVisibilityChecker } from '../../../renderer/stores/item-editor-registry.js';
import { TerminalManager } from '../../../renderer/terminal/terminal-manager.js';
import type { PlanChatMember } from '../../../src/types/plan-chat.js';

const member = (sessionId: string, name: string, colour: number): PlanChatMember =>
  ({ sessionId, name, colour, lead: colour === 1, activity: 'active' });

let members: PlanChatMember[];
let written: Array<[string, string]>;
let size: Record<string, number>;
let output: (sessionId: string, data: string) => void;
let changed: (change: { planId: string }) => void;
let onSave: ReturnType<typeof vi.fn>;
let sent: ReturnType<typeof vi.fn>;
let pane: HTMLElement;
let paneWidth: number;
let manager: TerminalManager;
let wrapper: VueWrapper;
let uninstallRouter: () => void;

const settle = async () => {
  await flushPromises();
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  await flushPromises();
};
const tab = (name: string) => wrapper.findAll('[role="tab"]').find((el) => el.text() === name)!;
const show = async (name: string) => { await tab(name).trigger('click'); await settle(); };
const pick = async (name: string) => {
  await wrapper.findAll('.plan-chat-member').find((el) => el.text().includes(name))!.trigger('click');
  await settle();
};
/** Where the terminals of a session are; one each, or a session is attached twice. */
const places = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-session-id="${id}"]`)]
  .map((el) => (pane.contains(el) ? 'pane' : 'plan'));
const screenOf = (id: string) => document.querySelector(`[data-session-id="${id}"]`)?.textContent;
function press(key: string, init: KeyboardEventInit = {}): void {
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
}

describe('terminal in the plan editor', () => {
  beforeEach(async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    localStorage.clear();
    setActivePinia(createPinia());
    members = [member('a', 'Alpha', 1), member('b', 'Beta', 2)];
    written = [];
    size = {};
    paneCols = 120;
    paneWidth = 900;
    onSave = vi.fn();
    sent = vi.fn(async () => ({ ok: true, entryId: 'e' }));
    const plan = { id: 'p1', title: 'Plan', status: 'coding', open: true };
    (window as any).gamepadCli = {
      ptyWrite: async (id: string, data: string) => { written.push([id, data]); },
      ptyResize: (id: string, cols: number) => { size[id] = cols; },
      onPtyData: (callback: typeof output) => { output = callback; return () => {}; },
      planChatRead: async () => structuredClone({ ok: true, plan, members, entries: [], more: false }),
      planChatNotebook: async () => ({ ok: true, plan, open: [], facts: [], deadEnds: [], other: [] }),
      planChatSend: sent,
      onPlanChatChanged: (callback: typeof changed) => { changed = callback; return () => {}; },
      planGetItem: async () => null,
      planList: async () => [], planDeps: async () => [], planSequenceList: async () => [], planAttachmentList: async () => [],
      configGetEscProtectionEnabled: async () => false,
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: async () => 'pasted' } });

    pane = document.createElement('div');
    Object.defineProperties(pane, { clientWidth: { get: () => paneWidth }, clientHeight: { get: () => 600 } });
    document.body.append(pane);
    manager = new TerminalManager(pane);
    setTerminalManager(manager);
    setItemEditorVisibilityChecker(() => wrapper.exists());
    const sessions = [{ id: 'a', name: 'Alpha', cliType: 'mock', processId: 1 }, { id: 'b', name: 'Beta', cliType: 'mock', processId: 2 }];
    state.sessions = sessions as typeof state.sessions;
    manager.hydrateSessions(sessions);
    manager.ensureTerminal('a');
    manager.ensureTerminal('b');
    uninstallRouter = installDockKeyRouter({
      getActiveSessionId: () => manager.getActiveSessionId(),
      getFocusedPane: () => 'terminal',
      isPaneVisible: () => true,
      isPanelOpen: () => true,
    });

    wrapper = mount(ItemEditor, {
      attachTo: document.body,
      props: { visible: true, sessionId: '', planId: 'p1', initialLabel: 'Plan', initialText: 'Body', planCallbacks: { onSave, onDelete: () => {} } },
    });
    manager.switchTo('a');
    await settle();
    await show('Conversation');
  });
  afterEach(() => {
    wrapper.unmount();
    uninstallRouter();
    manager.dispose();
    setTerminalManager(null);
    setItemEditorVisibilityChecker(() => false);
    state.sessions = [];
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  it('types only into the picked session, and never shows a session twice', async () => {
    await show('Terminal');
    expect(wrapper.text()).toContain('Pick a session to see its terminal');

    await pick('Beta');
    press('x');
    expect([places('a'), places('b')]).toEqual([['pane'], ['plan']]);

    await pick('Alpha');
    press('y');
    expect([places('a'), places('b')]).toEqual([['plan'], ['pane']]);
    expect(written).toEqual([['b', 'x'], ['a', 'y']]);
  });

  it('gives the terminal back with its size and output, by tab or by closing the editor', async () => {
    output('b', 'before ');
    await pick('Beta');
    await show('Terminal');
    expect(size.b).toBe(PLAN_COLS);
    output('b', 'during ');
    expect(screenOf('b')).toBe('before during ');

    await show('Chat');
    expect(places('b')).toEqual(['pane']);
    expect(screenOf('b')).toBe('before during ');
    expect(size.b).toBe(80);
    expect(document.querySelector<HTMLElement>('[data-session-id="b"]')!.style.display).toBe('none');

    // The one at the prompt, with the window resized meanwhile: the old size would be wrong.
    await pick('Alpha');
    await show('Terminal');
    expect(size.a).toBe(PLAN_COLS);
    paneWidth = 1100;
    paneCols = 150;
    wrapper.unmount();
    await settle();
    expect(places('a')).toEqual(['pane']);
    expect(size.a).toBe(150);
    expect(document.querySelector<HTMLElement>('[data-session-id="a"]')!.style.display).toBe('block');
  });

  it.each(['terminal', 'plan'])('hands no keys to another session when the picked one closes (%s first)', async (first) => {
    await pick('Alpha');
    await show('Terminal');
    const leavePlan = async () => { members = [member('b', 'Beta', 2)]; changed({ planId: 'p1' }); await settle(); };
    if (first === 'plan') await leavePlan();
    manager.detachTerminal('a');
    await settle();
    // The main window moved on to the next session, behind the editor.
    expect(manager.getActiveSessionId()).toBe('b');
    press('x');
    if (first === 'terminal') await leavePlan();
    press('y');

    expect(written).toEqual([]);
    expect(places('b')).toEqual(['pane']);
    expect(wrapper.text()).toContain('Pick a session to see its terminal');
  });

  it('keeps showing the terminal of a session that leaves the plan but still runs', async () => {
    await pick('Beta');
    await show('Terminal');
    members = [member('a', 'Alpha', 1)];
    changed({ planId: 'p1' });
    await settle();
    expect(places('b')).toEqual(['plan']);
    press('x');
    expect(written).toEqual([['b', 'x']]);

    // The next message is for everyone, and another look at the tab starts without a pick.
    await show('Chat');
    expect(places('b')).toEqual(['pane']);
    const box = wrapper.get('.plan-conversation textarea');
    await box.setValue('hello');
    await box.trigger('keydown', { key: 'Enter', ctrlKey: true });
    await settle();
    expect(sent.mock.calls[0]![0]).toMatchObject({ target: { kind: 'everyone' }, text: 'hello' });
    await show('Terminal');
    expect(wrapper.text()).toContain('Pick a session to see its terminal');
  });

  it('keeps the terminal\'s keys away from the plan, and Esc and paste reach the session', async () => {
    await pick('Beta');
    await show('Terminal');
    press('Enter', { ctrlKey: true });
    press('s', { ctrlKey: true });
    press('Escape');
    press('v', { ctrlKey: true });
    await settle();
    expect(written).toEqual([['b', 'Enter'], ['b', 's'], ['b', '\x1b'], ['b', 'pasted']]);

    const editor = wrapper.vm as unknown as { handleButton(button: string): boolean };
    editor.handleButton('B');
    expect(document.activeElement).toBe(tab('Terminal').element);
    expect(wrapper.emitted('close')).toBeUndefined();
    expect(onSave).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();

    editor.handleButton('B');
    expect(wrapper.emitted('close')).toHaveLength(1);
  });
});
