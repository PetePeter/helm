/**
 * CliIntegrationsTab — the G9 Reminder delivery section.
 *
 * Binding decisions under test (plan P-0790):
 * - one row per reminder, default marked when unset, effective mode selected
 * - a 'hook' mode that cannot be honoured SHOWS the fallback per CLI —
 *   a setting that quietly means something else is worse than no setting
 * - changing a select round-trips through the typed IPC channel
 *
 * The config client is a hand-rolled fake: real component, real store logic.
 */

/** @vitest-environment jsdom */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import CliIntegrationsTab from '../../../renderer/components/settings/pages/CliIntegrationsTab.vue';

const setCalls: Array<Record<string, string>> = [];
const injectionSetCalls: Array<Record<string, string>> = [];
const resetInjectionCalls: number[] = [];
let modes: Record<string, string> = {};
const providerCalls: Array<{ key: string; provider: string }> = [];
const role = vi.hoisted(() => ({ isAdmin: true }));
const loginFolders = vi.hoisted(() => ({ folders: [] as unknown[] }));
const hookStatus = vi.hoisted(() => ({ sandboxNote: '' }));

const CLAUDE_SNIPPET = '{\n  "hooks": { "SessionStart": [] }\n}';
const CODEX_SNIPPET = '{\n  "hooks": { "SessionStart": [] }\n}';
const COPILOT_SNIPPET = '{\n  "version": 1,\n  "hooks": { "sessionStart": [] }\n}';

vi.mock('../../../renderer/ipc/clients.js', () => ({
  profileClient: {
    profileActive: async () => ({ id: '1', name: 'Admin', hasPin: false, isAdmin: role.isAdmin }),
  },
  configClient: {
    hooksGetStatus: vi.fn(async () => ({
      success: true,
      ...(hookStatus.sandboxNote ? { sandboxNote: hookStatus.sandboxNote } : {}),
      items: [
        { provider: 'claude', label: 'Claude Code', status: 'installed', canInject: true, configPath: '~/.claude/settings.json', snippet: CLAUDE_SNIPPET },
        { provider: 'codex', label: 'Codex', status: 'not-installed', canInject: true, configPath: '~/.codex/hooks.json', snippet: CODEX_SNIPPET },
        { provider: 'copilot', label: 'GitHub Copilot CLI', status: 'installed', canInject: false, configPath: '~/.copilot/hooks/helm.json', snippet: COPILOT_SNIPPET },
      ],
    })),
    hooksGetLoginFolders: vi.fn(async () => ({ success: true, folders: loginFolders.folders })),
    hooksInstall: vi.fn(async () => ({ success: true })),
    hooksUninstall: vi.fn(async () => ({ success: true })),
    configGetHookInjections: vi.fn(async () => ({ success: true, overrides: {} })),
    configSetHookInjections: vi.fn(async (updates: Record<string, string>) => {
      injectionSetCalls.push(updates);
      return { success: true, overrides: updates };
    }),
    configResetHookInjections: vi.fn(async () => {
      resetInjectionCalls.push(1);
      return { success: true, overrides: {} };
    }),
    configGetReminderDelivery: vi.fn(async () => ({ success: true, modes })),
    configSetReminderDelivery: vi.fn(async (updates: Record<string, string>) => {
      setCalls.push(updates);
      modes = { ...modes, ...updates };
      return { success: true, modes };
    }),
  },
  toolsClient: {
    toolsGetAll: vi.fn(async () => ({
      cliTypes: {
        'uuid-a': { name: 'My Claude Tool', displayName: 'My Claude Tool', provider: 'claude' },
        'uuid-b': { name: 'Codex', displayName: 'Codex' },
        'uuid-c': { name: 'cmd', displayName: 'cmd' },
      },
    })),
    toolsSetCliTypeProvider: vi.fn(async (key: string, provider: string) => {
      providerCalls.push({ key, provider });
      return { success: true };
    }),
  },
}));

beforeEach(() => {
  role.isAdmin = true;
  loginFolders.folders = [];
  hookStatus.sandboxNote = '';
  injectionSetCalls.length = 0;
  resetInjectionCalls.length = 0;
});

async function factory() {
  const wrapper = mount(CliIntegrationsTab, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

function section(wrapper: Awaited<ReturnType<typeof factory>>, title: string) {
  const found = wrapper.findAll('.tg-section').find(s => s.find('.section-header__title').text() === title);
  if (!found) throw new Error(`No section titled "${title}"`);
  return found;
}

function reminderRows(wrapper: Awaited<ReturnType<typeof factory>>) {
  return section(wrapper, 'Reminder delivery').findAll('.settings-list-item').filter(row => row.find('select').exists());
}

describe('CliIntegrationsTab — Reminder delivery (G9)', () => {
  beforeEach(() => {
    setCalls.length = 0;
    modes = {};
  });

  it('renders one row per standing reminder', async () => {
    const wrapper = await factory();
    expect(wrapper.text()).toContain('Inter-session rules');
    expect(wrapper.text()).toContain('Remote chat reply instruction');
  });

  it('marks unset reminders as default and selects the effective mode', async () => {
    const wrapper = await factory();
    const rows = reminderRows(wrapper);
    // Defaults: rules/instruction hook, mode block pty.
    expect(rows[0].find('select').element.value).toBe('hook');
    expect(rows[1].find('select').element.value).toBe('hook');
    expect(rows).toHaveLength(2);
    expect(rows[0].text()).toContain('(default)');
  });

  it('shows the fallback per CLI for hook-mode reminders that cannot be honoured', async () => {
    const wrapper = await factory();
    const text = wrapper.text();
    // Codex has no hooks installed; Copilot can never inject.
    expect(text).toContain('Falls back to prepend for:');
    expect(text).toContain('Codex (not installed)');
    expect(text).toContain('GitHub Copilot CLI (cannot inject)');
    // Claude is installed and can inject — never named as falling back.
    expect(text).not.toContain('Claude Code (');
  });

  it('round-trips a mode change through the typed IPC channel', async () => {
    const wrapper = await factory();
    const rows = reminderRows(wrapper);
    await rows[1].find('select').setValue('off');
    await flushPromises();
    expect(setCalls).toEqual([{ remoteChatInstruction: 'off' }]);
  });
});

describe('CliIntegrationsTab — copy-ready hook registration code', () => {
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });

  /** One row per CLI, each carrying its snippet pre block. */
  function hookRows(wrapper: Awaited<ReturnType<typeof factory>>) {
    return wrapper.findAll('.settings-list-item').filter(row => row.find('pre').exists());
  }

  it('shows the config file path and the ready-to-copy snippet per CLI', async () => {
    const wrapper = await factory();
    const rows = hookRows(wrapper);
    expect(rows).toHaveLength(3);
    expect(rows[0].text()).toContain('~/.claude/settings.json');
    expect(rows[0].find('pre').text()).toBe(CLAUDE_SNIPPET);
    expect(rows[2].text()).toContain('~/.copilot/hooks/helm.json');
    expect(rows[2].find('pre').text()).toBe(COPILOT_SNIPPET);
    expect(rows[0].text()).toContain('Install/Update adds live context usage');
    expect(rows[0].text()).toContain('Copying the hook block alone does not add the badge');
  });

  it('describes manual unregistration per provider', async () => {
    const wrapper = await factory();
    const rows = hookRows(wrapper);
    // Claude/Codex: delete the entries whose command runs the shim.
    expect(rows[0].text()).toContain('helm-hook-shim.py');
    // Copilot: the Helm-owned file goes away entirely.
    expect(rows[2].text()).toContain('delete the file');
  });

  it('copies the snippet verbatim', async () => {
    const wrapper = await factory();
    const rows = hookRows(wrapper);
    await rows[1].findAll('button').find(b => b.text() === 'Copy')!.trigger('click');
    expect(writeText).toHaveBeenCalledWith(CODEX_SNIPPET);
  });

  it('disables hook install and removal with an Admin only hint for non-admins', async () => {
    role.isAdmin = false;
    const wrapper = await factory();
    const install = wrapper.findAll('button').find(button => button.text().trim() === 'Install');
    const remove = wrapper.findAll('button').find(button => button.text().trim() === 'Remove');
    expect(install?.element).toHaveProperty('disabled', true);
    expect(remove?.element).toHaveProperty('disabled', true);
    expect(wrapper.text()).toContain('Admin only');
  });

  it('disables hook install and removal in a sandbox, whose hooks belong to the real install', async () => {
    hookStatus.sandboxNote = 'Sandbox: hooks come from your real install.';
    const wrapper = await factory();
    const install = wrapper.findAll('button').find(button => button.text().trim() === 'Install');
    const remove = wrapper.findAll('button').find(button => button.text().trim() === 'Remove');
    expect(install?.element).toHaveProperty('disabled', true);
    expect(remove?.element).toHaveProperty('disabled', true);
    expect(wrapper.get('[data-testid="sandbox-hook-note"]').text()).toContain('Sandbox:');
  });

  it('disables machine-wide hook injection editing and reset for non-admins', async () => {
    role.isAdmin = false;
    const wrapper = await factory();
    const injections = section(wrapper, 'Hook injections');

    expect((injections.find('textarea').element as HTMLTextAreaElement).disabled).toBe(true);
    expect(injections.find('button').element).toHaveProperty('disabled', true);
    expect(injections.findAll('.hook-injection-list__item').every(button => (button.element as HTMLButtonElement).disabled)).toBe(true);
    expect(injections.text()).toContain('Admin only');

    await injections.find('textarea').setValue('attempted change');
    await injections.find('button').trigger('click');
    await flushPromises();
    expect(injectionSetCalls).toEqual([]);
    expect(resetInjectionCalls).toEqual([]);
  });
});

describe('CliIntegrationsTab — tool provider mapping', () => {
  beforeEach(() => {
    providerCalls.length = 0;
  });

  /** One row per configured CLI type, each carrying its provider dropdown. */
  function mappingRows(wrapper: Awaited<ReturnType<typeof factory>>) {
    return section(wrapper, 'Tool mapping').findAll('.settings-list-item');
  }

  it('lists every configured CLI type with its current provider', async () => {
    const wrapper = await factory();
    const rows = mappingRows(wrapper);
    expect(rows).toHaveLength(3);
    expect(rows[0].text()).toContain('My Claude Tool');
    expect((rows[0].find('select').element as HTMLSelectElement).value).toBe('claude');
    // Auto-migration fills what it can; a shell stays unset.
    expect((rows[2].find('select').element as HTMLSelectElement).value).toBe('');
  });

  it('persists a provider choice through the tools channel', async () => {
    const wrapper = await factory();
    await mappingRows(wrapper)[1].find('select').setValue('copilot');
    await flushPromises();
    expect(providerCalls).toEqual([{ key: 'uuid-b', provider: 'copilot' }]);
  });
});

describe('CliIntegrationsTab — Login folders (second account)', () => {
  const DEFAULT_CLAUDE = {
    provider: 'claude', label: 'Claude Code', dir: 'C:\\u\\.claude', isDefault: true, installable: true,
    canInject: true, status: 'installed', cliTypes: [{ id: 'claude-main', label: 'Claude' }],
  };
  const WORK = {
    provider: 'claude', label: 'Claude Code', dir: 'D:\\accounts\\work', isDefault: false, installable: true,
    canInject: true, status: 'not-installed',
    cliTypes: [{ id: 'a', label: 'Claude (work)' }, { id: 'b', label: 'Claude (work, yolo)' }],
  };

  it('shows no Login folders section when every tool uses a default folder', async () => {
    loginFolders.folders = [DEFAULT_CLAUDE];
    const wrapper = await factory();

    expect(wrapper.findAll('.tg-section').some(s => s.find('.section-header__title').text() === 'Login folders')).toBe(false);
  });

  it('lists a second account folder once, naming every tool that shares it, with an Install hooks button', async () => {
    loginFolders.folders = [DEFAULT_CLAUDE, WORK];
    const wrapper = await factory();

    const rows = section(wrapper, 'Login folders').findAll('[data-testid="login-folder-row"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].text()).toContain('D:\\accounts\\work');
    expect(rows[0].text()).toContain('Claude (work), Claude (work, yolo)');
    expect(rows[0].text()).toContain('Not installed');
    expect(rows[0].text()).toContain('Install hooks');
  });

  it('installs into that folder, passing provider and folder', async () => {
    loginFolders.folders = [WORK];
    const { configClient } = await import('../../../renderer/ipc/clients.js');
    const wrapper = await factory();

    await section(wrapper, 'Login folders').find('button').trigger('click');
    await flushPromises();

    expect(configClient.hooksInstall).toHaveBeenCalledWith('claude', 'D:\\accounts\\work');
  });

  it('offers Remove, not Install, once the folder is hooked, and disables both for a non-admin', async () => {
    loginFolders.folders = [{ ...WORK, status: 'installed' }];
    role.isAdmin = false;
    const wrapper = await factory();

    const buttons = section(wrapper, 'Login folders').findAll('button');
    expect(buttons.map(b => b.text())).toEqual(['Remove']);
    expect(buttons[0].attributes('disabled')).toBeDefined();
  });
});
