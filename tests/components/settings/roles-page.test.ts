/**
 * @vitest-environment jsdom
 *
 * Settings > Roles, the real page over the real RoleManager: a reset must reach the
 * open editor, or the next key press saves the old text back.
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_ROLES, RoleManager } from '../../../src/session/role-manager.js';
import type { RoleDefinition } from '../../../src/types/factory.js';
import { AUTOSAVE_DEBOUNCE_MS, settingsSaveState } from '../../../renderer/composables/useAutosave.js';

const backend = vi.hoisted(() => ({
  roles: null as unknown as import('../../../src/session/role-manager.js').RoleManager,
  enforcement: (): Promise<object> => Promise.resolve({}),
  beforeSet: (): Promise<void> => Promise.resolve(),
  beforeDelete: (): Promise<void> => Promise.resolve(),
  saves: 0,
}));

vi.mock('../../../renderer/ipc/clients.js', () => ({
  factoryClient: {
    factoryRoles: async () => backend.roles.list(),
    factoryRoleUsage: async () => ({}),
    factoryEnforcement: () => backend.enforcement(),
    factoryRoleSet: async (role: RoleDefinition) => { backend.saves++; await backend.beforeSet(); return backend.roles.set(role); },
    factoryRoleDelete: async (id: string) => { await backend.beforeDelete(); backend.roles.delete(id); },
  },
  skillsClient: { skillList: async () => [] },
}));

import RolesPage from '../../../renderer/components/settings/tools/RolesPage.vue';

const shipped = BUILTIN_ROLES.find(role => role.id === 'worker')!.brief;
const stored = () => backend.roles.get('worker')!.brief;
let page: VueWrapper;

const shown = () => (page.get('#role-brief').element as HTMLTextAreaElement).value;
const type = (text: string) => page.get('#role-brief').setValue(text);
const autosaved = async () => { await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS); await flushPromises(); };
const offers = (label: string) => page.findAll('button').some(button => button.text() === label);
async function press(label: string): Promise<void> {
  await page.findAll('button').find(button => button.text() === label)!.trigger('click');
  await flushPromises();
}
async function select(name: string): Promise<void> {
  await page.findAll('.master-detail__name').find(row => row.text() === name)!.trigger('click');
  await flushPromises();
}

beforeEach(async () => {
  vi.useFakeTimers();
  const worker = BUILTIN_ROLES.find(role => role.id === 'worker')!;
  backend.roles = new RoleManager({ initial: [{ ...worker, brief: 'my old text', customised: true }], persist: () => {} });
  backend.enforcement = () => Promise.resolve({});
  backend.beforeSet = () => Promise.resolve();
  backend.beforeDelete = () => Promise.resolve();
  backend.saves = 0;
  page = mount(RolesPage);
  await flushPromises();
  await select('Worker');
  expect(shown()).toBe('my old text');
});

afterEach(() => {
  page.unmount();
  vi.useRealTimers();
});

describe('Settings > Roles reset', () => {
  it('shows the default at once, and the next key press edits that default', async () => {
    // The enforcement probe is slow; the reset text must not wait for it.
    backend.enforcement = () => new Promise(() => {});
    await press('Reset to default');
    await press('Reset anyway');
    expect(shown()).toBe(shipped);

    await type(`${shown()}!`);
    await autosaved();
    expect(stored()).toBe(`${shipped}!`);
  });

  it('drops an edit still waiting to be saved, and one typed while the reset runs', async () => {
    let finishDelete = (): void => {};
    backend.beforeDelete = () => new Promise(resolve => { finishDelete = resolve; });
    await press('Reset to default');
    await type('waiting edit');
    await press('Reset anyway');
    await type('typed during the reset');
    await autosaved();
    finishDelete();
    await flushPromises();
    await autosaved();
    expect(shown()).toBe(shipped);
    expect(stored()).toBe(shipped);
  });

  it('still saves a pending edit when another role is selected', async () => {
    await type('edited');
    await select('Reviewer');
    expect(stored()).toBe('edited');
    expect(shown()).toBe(backend.roles.get('reviewer')!.brief);
  });

  it('is offered once the first edit of a built-in is saved, without selecting it again', async () => {
    await select('Reviewer');
    expect(offers('Reset to default')).toBe(false);
    await type('first edit');
    await autosaved();
    expect(offers('Reset to default')).toBe(true);
    await autosaved();
    expect(backend.saves).toBe(1);

    await press('Reset to default');
    await press('Reset anyway');
    expect(shown()).toBe(BUILTIN_ROLES.find(role => role.id === 'reviewer')!.brief);
    expect(offers('Reset to default')).toBe(false);
  });

  it('keeps text typed while the first save runs, and saves it next', async () => {
    let finishSave = (): void => {};
    await select('Reviewer');
    backend.beforeSet = () => new Promise(resolve => { finishSave = resolve; });
    await type('first edit');
    await autosaved();
    await type('first edit, and more');
    backend.beforeSet = () => Promise.resolve();
    finishSave();
    await flushPromises();
    expect(offers('Reset to default')).toBe(true);
    expect(shown()).toBe('first edit, and more');
    await autosaved();
    expect(backend.roles.get('reviewer')!.brief).toBe('first edit, and more');
  });

  it('drops the armed reset when the default typed back by hand is saved', async () => {
    await press('Reset to default');
    await type(shipped);
    await autosaved();
    expect(offers('Reset anyway')).toBe(false);
    expect(page.text()).not.toContain('Press again to confirm');
  });

  it('confirming a reset right after typing the default back is not an error', async () => {
    await press('Reset to default');
    await type(shipped);
    await press('Reset anyway');
    expect(settingsSaveState.status).toBe('saved');
    expect(stored()).toBe(shipped);
    expect(shown()).toBe(shipped);
  });
});
