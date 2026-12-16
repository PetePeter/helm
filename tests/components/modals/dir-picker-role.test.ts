/**
 * The New session role picker inside the directory picker (docs/tools-and-roles.md): the role row,
 * pad navigation to it, and the Partial/None warning that turns Start into "Start anyway".
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import DirPickerModal from '../../../renderer/components/modals/DirPickerModal.vue';
import { BUILTIN_ROLES } from '../../../src/session/role-manager.js';
import { rolePickerOptions, rolePickerWarning } from '../../../renderer/components/settings/tools/enforcement-view.js';
import type { RoleEnforcementTable } from '../../../src/types/factory.js';

const items = [{ name: 'proj', path: 'C:\\proj' }];
const table: RoleEnforcementTable = { cmd: { name: 'cmd', roles: {
  'factory-manager': { level: 'none', reason: 'Plain shell' },
  'sequence-manager': { level: 'none', reason: 'Plain shell' },
  worker: { level: 'none', reason: 'Plain shell' },
  reviewer: { level: 'none', reason: 'Plain shell' },
} } };
const roles = rolePickerOptions(BUILTIN_ROLES, table, 'cmd');
const warningFor = (id: string) => rolePickerWarning(table, 'cmd', BUILTIN_ROLES.find(r => r.id === id)!);

let w: VueWrapper<any> | null = null;
afterEach(() => { w?.unmount(); w = null; document.body.innerHTML = ''; });

function open(roleId: string) {
  w = mount(DirPickerModal, {
    props: { visible: true, cliType: 'cmd', items, roles, roleId, roleWarning: warningFor(roleId) },
    attachTo: document.body,
  });
  return w;
}

describe('DirPickerModal — role picker', () => {
  it('moves to the role row with Up and steps over a role session_create cannot start', () => {
    const wrapper = open('sequence-manager');
    wrapper.vm.handleButton('DPadUp');
    wrapper.vm.handleButton('DPadRight');
    // worker (own worktree) is disabled: the next startable role is reviewer
    expect(wrapper.emitted('update:roleId')).toEqual([['reviewer']]);
    expect(document.body.textContent).toContain('Started by a sequence manager (factory_spawn).');
  });

  it('starts at once with Ad hoc: no warning, A on a folder selects it', () => {
    const wrapper = open('adhoc');
    expect(document.querySelector('[data-testid="role-warning"]')).toBeNull();
    wrapper.vm.handleButton('A');
    expect(wrapper.emitted('select')).toEqual([['C:\\proj', '']]);
  });

  it('on a weak role, A on a folder focuses Start anyway; A again starts', () => {
    const wrapper = open('reviewer');
    expect(document.querySelector('[data-testid="role-warning"]')?.textContent).toContain('cannot enforce the Reviewer role at all');
    wrapper.vm.handleButton('A');
    expect(wrapper.emitted('select')).toBeUndefined();
    wrapper.vm.handleButton('A');
    expect(wrapper.emitted('select')).toEqual([['C:\\proj', '']]);
  });

  it('Choose another tool is one pad step from Start anyway', () => {
    const wrapper = open('reviewer');
    wrapper.vm.handleButton('A');
    wrapper.vm.handleButton('DPadRight');
    wrapper.vm.handleButton('A');
    expect(wrapper.emitted('choose-tool')).toHaveLength(1);
    expect(wrapper.emitted('select')).toBeUndefined();
  });
});
