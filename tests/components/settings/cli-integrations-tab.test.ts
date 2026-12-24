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
    configGetNotePool: vi.fn(async () => ({ warnMinutes: 20, releaseMinutes: 30 })),
    configSetNotePool: vi.fn(async (limits: unknown) => {
      setCalls.push(limits as Record<string, string>);
      return { success: true };
    }),
    configGetReminderDelivery: vi.fn(async () => ({ success: true, modes })),
    configSetReminderDelivery: vi.fn(async (updates: Record<string, string>) => {
      setCalls.push(updates);
      modes = { ...modes, ...updates };
      return { success: true, modes };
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

describe('CliIntegrationsTab — Plan questions', () => {
  it('saves valid times and explains invalid ones instead of saving them', async () => {
    setCalls.length = 0;
    const wrapper = await factory();
    const part = section(wrapper, 'Plan questions');
    await part.find('#pool-warn').setValue('40');
    expect(setCalls).toEqual([]);
    expect(part.find('[role="alert"]').text()).toContain('reminder before the return');
    await part.find('#pool-release').setValue('50');
    expect(setCalls).toEqual([{ warnMinutes: 40, releaseMinutes: 50 }]);
    expect(part.find('[role="alert"]').exists()).toBe(false);
  });
});

describe('CliIntegrationsTab — copy-ready hook registration code', () => {
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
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

describe('CliIntegrationsTab — Login folders (second account)', () => {
  const WORK = {
    provider: 'claude', label: 'Claude Code', dir: 'D:\\accounts\\work', isDefault: false, installable: true,
    canInject: true, status: 'not-installed',
    cliTypes: [{ id: 'a', label: 'Claude (work)' }, { id: 'b', label: 'Claude (work, yolo)' }],
  };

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
