/**
 * Vue SFC modal component tests — Phase 3.
 *
 * Tests all 9 modal components using @vue/test-utils mount().
 * Each modal is tested for: rendering, visibility, gamepad navigation,
 * emit events, and modal stack integration.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { useModalStack } from '../../../renderer/composables/useModalStack.js';

// Stub Teleport so content renders inline (not teleported outside wrapper).
const GLOBAL_STUBS = { teleport: true } as const;

// ============================================================================
// ConfirmDialog
// ============================================================================

import ConfirmDialog from '../../../renderer/components/modals/ConfirmDialog.vue';

describe('ConfirmDialog.vue', () => {
  let modalStack: ReturnType<typeof useModalStack>;

  beforeEach(() => {
    modalStack = useModalStack();
    modalStack.clear();
  });

  function factory(props: Record<string, any> = {}) {
    return mount(ConfirmDialog, {
      props: {
        visible: true,
        modalId: 'test-confirm',
        title: 'Confirm Thing',
        ariaLabel: 'Confirm thing',
        buttons: [
          { id: 'cancel', label: 'Cancel' },
          { id: 'save', label: 'Save', variant: 'primary' },
          { id: 'delete', label: 'Delete', variant: 'danger' },
        ],
        selectedIndex: 0,
        cancelActionId: 'cancel',
        ...props,
      },
      attachTo: document.body,
      global: { stubs: GLOBAL_STUBS },
      slots: { default: '<div class="confirm-body">Body text</div>' },
    });
  }

  it('handles gamepad selection across three buttons', async () => {
    const w = factory();
    await w.setProps({ selectedIndex: 0 });
    (w.vm as any).handleButton('DPadDown');
    expect(w.emitted('update:selectedIndex')?.[1]).toEqual([1]);
    await w.setProps({ selectedIndex: 1 });
    (w.vm as any).handleButton('DPadDown');
    expect(w.emitted('update:selectedIndex')?.[2]).toEqual([2]);
    w.unmount();
  });

  it('B emits cancel and closes', () => {
    const w = factory();
    (w.vm as any).handleButton('B');
    expect(w.emitted('cancel')).toHaveLength(1);
    expect(w.emitted('update:visible')?.[0]).toEqual([false]);
    w.unmount();
  });
});

// ============================================================================
// CloseConfirmModal
// ============================================================================

import CloseConfirmModal from '../../../renderer/components/modals/CloseConfirmModal.vue';

describe('CloseConfirmModal.vue', () => {
  let modalStack: ReturnType<typeof useModalStack>;

  beforeEach(() => {
    modalStack = useModalStack();
    modalStack.clear();
  });

  function factory(props: Partial<InstanceType<typeof CloseConfirmModal>['$props']> = {}) {
    return mount(CloseConfirmModal, {
      props: {
        visible: true,
        sessionName: 'test-session',
        ...props,
      },
      attachTo: document.body,
      global: { stubs: GLOBAL_STUBS },
    });
  }

  it('pushes onto modal stack when visible', async () => {
    const w = factory();
    expect(modalStack.has('close-confirm')).toBe(true);
    w.unmount();
  });

  it('pops from modal stack when hidden', async () => {
    const w = factory();
    expect(modalStack.has('close-confirm')).toBe(true);
    await w.setProps({ visible: false });
    expect(modalStack.has('close-confirm')).toBe(false);
    w.unmount();
  });

  it('gamepad D-pad left/right toggles selection', () => {
    const w = factory();
    const vm = w.vm as any;
    expect(vm.selectedIndex).toBe(0); // Cancel
    vm.handleButton('DPadRight');
    expect(vm.selectedIndex).toBe(1); // Close
    vm.handleButton('DPadLeft');
    expect(vm.selectedIndex).toBe(0); // Cancel
    w.unmount();
  });

  it('gamepad A on Cancel emits cancel', () => {
    const w = factory();
    const vm = w.vm as any;
    vm.selectedIndex = 0;
    vm.handleButton('A');
    expect(w.emitted('cancel')).toHaveLength(1);
    w.unmount();
  });

  it('gamepad A on Close emits confirm', () => {
    const w = factory();
    const vm = w.vm as any;
    vm.selectedIndex = 1;
    vm.handleButton('A');
    expect(w.emitted('confirm')).toHaveLength(1);
    w.unmount();
  });

  it('gamepad B emits cancel', () => {
    const w = factory();
    const vm = w.vm as any;
    vm.handleButton('B');
    expect(w.emitted('cancel')).toHaveLength(1);
    w.unmount();
  });
});

// ============================================================================
// PlanDeleteConfirmModal
// ============================================================================

import PlanDeleteConfirmModal from '../../../renderer/components/modals/PlanDeleteConfirmModal.vue';

describe('PlanDeleteConfirmModal.vue', () => {
  let modalStack: ReturnType<typeof useModalStack>;

  beforeEach(() => {
    modalStack = useModalStack();
    modalStack.clear();
  });

  function factory(props: Partial<InstanceType<typeof PlanDeleteConfirmModal>['$props']> = {}) {
    return mount(PlanDeleteConfirmModal, {
      props: { visible: true, planTitle: 'Fix auth bug', ...props },
      attachTo: document.body,
      global: { stubs: GLOBAL_STUBS },
    });
  }

  it('Archive button emits confirm', async () => {
    const w = factory();
    const archiveBtn = w.findAll('button').find(b => b.text() === 'Archive')!;
    expect(archiveBtn.attributes('tabindex')).toBe('-1');
    await archiveBtn.trigger('click');
    expect(w.emitted('confirm')).toHaveLength(1);
    w.unmount();
  });

  it('gamepad B emits cancel', () => {
    const w = factory();
    const vm = w.vm as any;
    vm.handleButton('B');
    expect(w.emitted('cancel')).toHaveLength(1);
    w.unmount();
  });
});

// ============================================================================
// BulkCleanupModal
// ============================================================================

import BulkCleanupModal from '../../../renderer/components/modals/BulkCleanupModal.vue';

describe('BulkCleanupModal.vue', () => {
  let modalStack: ReturnType<typeof useModalStack>;

  beforeEach(() => {
    modalStack = useModalStack();
    modalStack.clear();
  });

  function factory(props: Partial<InstanceType<typeof BulkCleanupModal>['$props']> = {}) {
    return mount(BulkCleanupModal, {
      props: { visible: true, title: 'Clear Completed Plans', lines: [{ count: 3, noun: 'completed plan' }], dirName: 'my-project', ...props },
      attachTo: document.body,
      global: { stubs: GLOBAL_STUBS },
    });
  }

  it('renders every count, pluralized, with the dirName', () => {
    const w = factory({
      dirName: 'backend',
      lines: [{ count: 1, noun: 'empty sequence' }, { count: 5, noun: 'unreferenced context' }],
    });
    expect(w.text()).toContain('backend');
    expect(w.text()).toContain('1 empty sequence');
    expect(w.text()).not.toContain('1 empty sequences');
    expect(w.text()).toContain('5 unreferenced contexts');
    w.unmount();
  });

  it('gamepad A on Clear emits confirm', () => {
    const w = factory();
    const vm = w.vm as any;
    vm.selectedIndex = 1;
    vm.handleButton('A');
    expect(w.emitted('confirm')).toHaveLength(1);
    w.unmount();
  });

  it('gamepad B emits cancel', () => {
    const w = factory();
    const vm = w.vm as any;
    vm.handleButton('B');
    expect(w.emitted('cancel')).toHaveLength(1);
    w.unmount();
  });
});

// ============================================================================
// QuickSpawnModal
// ============================================================================

import QuickSpawnModal from '../../../renderer/components/modals/QuickSpawnModal.vue';

describe('QuickSpawnModal.vue', () => {
  const cliTypes = ['claude-code', 'copilot-cli', 'generic'];

  let modalStack: ReturnType<typeof useModalStack>;

  beforeEach(() => {
    modalStack = useModalStack();
    modalStack.clear();
  });

  function factory(props: Record<string, any> = {}) {
    return mount(QuickSpawnModal, {
      props: { visible: true, cliTypes, ...props },
      attachTo: document.body,
      global: { stubs: GLOBAL_STUBS, plugins: [createPinia()] },
    });
  }

  it('gamepad D-pad down moves selection (clamped)', () => {
    const w = factory();
    const vm = w.vm as any;
    expect(vm.selectedIndex).toBe(0);
    vm.handleButton('DPadDown');
    expect(vm.selectedIndex).toBe(1);
    vm.handleButton('DPadDown');
    expect(vm.selectedIndex).toBe(2);
    vm.handleButton('DPadDown');
    expect(vm.selectedIndex).toBe(2); // clamped
    w.unmount();
  });

  it('gamepad A selects CLI type', () => {
    const w = factory();
    const vm = w.vm as any;
    vm.handleButton('DPadDown'); // index 1 = copilot-cli
    vm.handleButton('A');
    expect(w.emitted('select')?.[0]).toEqual(['copilot-cli']);
    w.unmount();
  });

  it('gamepad B cancels', () => {
    const w = factory();
    const vm = w.vm as any;
    vm.handleButton('B');
    expect(w.emitted('cancel')).toHaveLength(1);
    w.unmount();
  });

  it('jump number Digit2 selects the second CLI type immediately', () => {
    const w = factory();
    const vm = w.vm as any;
    vm.handleButton('Digit2');
    expect(w.emitted('select')?.[0]).toEqual(['copilot-cli']);
    w.unmount();
  });
});

// ============================================================================
// DirPickerModal
// ============================================================================

import DirPickerModal from '../../../renderer/components/modals/DirPickerModal.vue';

describe('DirPickerModal.vue', () => {
  const dirs = [
    { name: 'project-a', path: 'C:\\dev\\project-a' },
    { name: 'project-b', path: 'C:\\dev\\project-b' },
    { name: 'project-c', path: 'C:\\dev\\project-c' },
  ];

  let modalStack: ReturnType<typeof useModalStack>;

  beforeEach(() => {
    modalStack = useModalStack();
    modalStack.clear();
  });

  function factory(props: Record<string, any> = {}) {
    return mount(DirPickerModal, {
      props: { visible: true, cliType: 'claude-code', items: dirs, ...props },
      attachTo: document.body,
      global: { stubs: GLOBAL_STUBS },
    });
  }

  describe('master/detail when project metadata is present', () => {
    const projectDirs = [
      { name: 'repo app', path: 'C:\\dev\\repo\\app', projectId: 'p1', projectName: 'Repo' },
      { name: 'repo root', path: 'C:\\dev\\repo', projectId: 'p1', projectName: 'Repo', isCanonical: true },
      { name: 'site', path: 'C:\\dev\\site', projectId: 'p2', projectName: 'Site' },
    ];
    const open = (props: Record<string, any> = {}) => factory({ items: projectDirs, ...props });

    it('up/down in the project pane switches the right pane and resets dir focus', async () => {
      const w = open();
      const vm = w.vm as any;
      vm.handleButton('DPadRight');
      vm.handleButton('DPadDown');
      expect(vm.selectedIndex).toBe(1);
      vm.handleButton('DPadLeft');
      vm.handleButton('DPadDown');
      await w.vm.$nextTick();
      expect(vm.projectIndex).toBe(1);
      expect(vm.selectedIndex).toBe(0);
      expect(w.findAll('.dir-picker-item').map(d => d.find('.dir-picker-item__path').text())).toEqual(['C:\\dev\\site']);
      w.unmount();
    });

    it('A on a project enters its dirs, A on a dir spawns there', () => {
      const w = open();
      const vm = w.vm as any;
      vm.handleButton('A');
      expect(vm.pane).toBe('dirs');
      expect(w.emitted('select')).toBeUndefined();
      vm.handleButton('DPadDown');
      vm.handleButton('A');
      expect(w.emitted('select')?.[0]).toEqual(['C:\\dev\\repo\\app', '']);
      w.unmount();
    });

    it('B in the dir pane steps back to projects; B in the project pane cancels', () => {
      const w = open();
      const vm = w.vm as any;
      vm.handleButton('A');
      vm.handleButton('B');
      expect(vm.pane).toBe('projects');
      expect(w.emitted('cancel')).toBeUndefined();
      vm.handleButton('B');
      expect(w.emitted('cancel')).toHaveLength(1);
      w.unmount();
    });

    it('jump keys pick a dir of the focused project from either pane', () => {
      const w = open();
      (w.vm as any).handleButton('Digit2');
      expect(w.emitted('select')?.[0]).toEqual(['C:\\dev\\repo\\app', '']);
      w.unmount();
    });
  });
});

// ============================================================================
// ContextMenu
// ============================================================================

import ContextMenu from '../../../renderer/components/modals/ContextMenu.vue';

describe('ContextMenu.vue', () => {
  let modalStack: ReturnType<typeof useModalStack>;

  beforeEach(() => {
    modalStack = useModalStack();
    modalStack.clear();
  });

  function factory(props: Record<string, any> = {}) {
    return mount(ContextMenu, {
      props: {
        visible: true,
        hasSelection: false,
        targetSessionId: 'session-1',
        selectedText: 'captured text',
        position: null,
        isInGrid: false,
        ...props,
      },
      attachTo: document.body,
      global: { stubs: GLOBAL_STUBS },
    });
  }

  it('disables paste when the target session no longer exists', async () => {
    const w = factory({ targetSessionId: null });
    await w.find('[data-action="group:Cursor"]').trigger('click');
    const pasteItem = w.find('[data-action="paste"]');
    expect(pasteItem.classes()).toContain('context-menu-item--disabled');
    w.unmount();
  });

  it('keeps management actions in frozen menus while disabling delivery actions', async () => {
    const w = factory({
      mode: 'session',
      hasSelection: true,
      sessionFlags: { locked: false, frozen: true, keepWarm: false },
    });
    expect(w.find('[data-action="group:Cursor"]').exists()).toBe(false);
    await w.find('[data-action="group:Session"]').trigger('click');
    expect(w.find('[data-action="toggle-freeze"]').text()).toMatch(/unfreeze/i);
    expect(w.find('[data-action="rename-session"]').attributes('aria-disabled')).toBe('false');
    expect(w.find('[data-action="move-to-group"]').attributes('aria-disabled')).toBe('false');
    w.unmount();
  });

  it('gamepad A emits target and captured selection with the action', async () => {
    const w = factory();
    await w.find('[data-action="group:Session"]').trigger('click');
    const vm = w.vm as any;
    vm.selectedIndex = vm.menuItems.findIndex((item: { id: string }) => item.id === 'new-session');
    vm.handleButton('A');
    expect(w.emitted('action')?.[0]).toEqual([{
      id: 'new-session', targetSessionId: 'session-1', selectedText: 'captured text',
    }]);
    w.unmount();
  });
});

// ============================================================================
// FormModal
// ============================================================================

import FormModal from '../../../renderer/components/modals/FormModal.vue';

describe('FormModal.vue', () => {
  const fields = [
    { key: 'name', label: 'Name', defaultValue: 'My Project' },
    { key: 'path', label: 'Path', type: 'text' as const, browse: true },
    { key: 'type', label: 'Type', type: 'select' as const, options: [
      { label: 'CLI', value: 'cli' },
      { label: 'GUI', value: 'gui' },
    ], defaultValue: 'cli' },
    { key: 'description', label: 'Description', type: 'textarea' as const },
  ];

  let modalStack: ReturnType<typeof useModalStack>;

  beforeEach(() => {
    modalStack = useModalStack();
    modalStack.clear();
  });

  function factory(props: Record<string, any> = {}) {
    return mount(FormModal, {
      props: { visible: true, title: 'Add Directory', fields, ...props },
      attachTo: document.body,
      global: { stubs: GLOBAL_STUBS },
    });
  }

  it('shows inline validation errors and stays open on invalid save', async () => {
    const w = mount(FormModal, {
      props: {
        visible: true,
        title: 'Add Action',
        fields: [
          { key: 'title', label: 'Title', required: true, defaultValue: '' },
          { key: 'description', label: 'Description', type: 'textarea' as const },
        ],
      },
      attachTo: document.body,
      global: { stubs: GLOBAL_STUBS },
    });

    const saveBtn = w.findAll('button').find(b => b.text() === 'Save')!;
    await saveBtn.trigger('click');

    expect(w.emitted('save')).toBeUndefined();
    expect(w.emitted('update:visible')).toBeUndefined();
    expect(w.find('#form-title').attributes('aria-invalid')).toBe('true');
    expect(w.find('[role="alert"]').text()).toBe('Title is required.');
    expect(w.find('.modal').exists()).toBe(true);
    w.unmount();
  });

  it('clears required-field errors after valid input and then saves', async () => {
    const w = mount(FormModal, {
      props: {
        visible: true,
        title: 'Add Action',
        fields: [
          { key: 'title', label: 'Title', required: true, defaultValue: '' },
        ],
      },
      attachTo: document.body,
      global: { stubs: GLOBAL_STUBS },
    });

    const saveBtn = w.findAll('button').find(b => b.text() === 'Save')!;
    await saveBtn.trigger('click');
    expect(w.find('[role="alert"]').text()).toBe('Title is required.');

    const titleInput = w.find('#form-title');
    await titleInput.setValue('Ship it');
    expect(w.find('[role="alert"]').exists()).toBe(false);
    await w.vm.$nextTick();
    expect(w.find('#form-title').attributes('aria-invalid')).toBeUndefined();

    const currentSaveBtn = w.findAll('button').find(b => b.text() === 'Save')!;
    await currentSaveBtn.trigger('click');
    expect(w.emitted('save')?.[0]?.[0]).toEqual({ title: 'Ship it' });
    expect(w.emitted('update:visible')?.[0]).toEqual([false]);
    w.unmount();
  });

  describe('multiline field', () => {
    const noteFields = [{ key: 'note', label: 'Note', type: 'multiline' as const }];

    it('Ctrl+Enter saves and closes; plain Enter does not', async () => {
      const w = factory({ fields: noteFields });
      const note = w.find('#form-note');
      await note.setValue('line one\nline two');
      await note.trigger('keydown', { key: 'Enter' });
      expect(w.emitted('save')).toBeUndefined();
      await note.trigger('keydown', { key: 'Enter', ctrlKey: true });
      expect(w.emitted('save')?.[0]?.[0]).toEqual({ note: 'line one\nline two' });
      expect(w.emitted('update:visible')?.[0]).toEqual([false]);
      w.unmount();
    });
  });

  it('Tab focus trap wraps within form fields', async () => {
    const w = factory();
    const overlay = w.find('.modal-overlay');
    const nameInput = w.find('#form-name').element as HTMLInputElement;
    const saveButton = w.findAll('button').find(b => b.text() === 'Save')!.element as HTMLButtonElement;

    saveButton.focus();
    await overlay.trigger('keydown', { key: 'Tab' });
    expect(document.activeElement).toBe(nameInput);

    nameInput.focus();
    await overlay.trigger('keydown', { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(saveButton);
    w.unmount();
  });
});

// ============================================================================
// BindingEditorModal
// ============================================================================

import BindingEditorModal from '../../../renderer/components/modals/BindingEditorModal.vue';

describe('BindingEditorModal.vue', () => {
  let modalStack: ReturnType<typeof useModalStack>;

  beforeEach(() => {
    modalStack = useModalStack();
    modalStack.clear();
  });

  function factory(props: Record<string, any> = {}) {
    return mount(BindingEditorModal, {
      props: {
        visible: true,
        buttonName: 'A',
        profileName: 'Default',
        binding: null,
        ...props,
      },
      attachTo: document.body,
      global: { stubs: GLOBAL_STUBS },
    });
  }

  it('Save emits binding with keyboard data', async () => {
    const w = factory();
    // Set sequence
    const textarea = w.find('#be-sequence');
    await textarea.setValue('/help{Enter}');
    const saveBtn = w.findAll('button').find(b => b.text() === 'Save')!;
    await saveBtn.trigger('click');
    const emitted = w.emitted('save')?.[0]?.[0] as any;
    expect(emitted.action).toBe('keyboard');
    expect(emitted.sequence).toBe('/help{Enter}');
    w.unmount();
  });

  it('populates from existing binding', () => {
    const w = factory({
      binding: { action: 'voice', key: 'F5', mode: 'hold', target: 'terminal' },
    });
    const vm = w.vm as any;
    expect(vm.actionType).toBe('voice');
    expect(vm.voiceKey).toBe('F5');
    expect(vm.voiceMode).toBe('hold');
    expect(vm.voiceTarget).toBe('terminal');
    w.unmount();
  });

  it('Tab focus trap wraps within binding editor fields', async () => {
    const w = factory();
    const overlay = w.find('.modal-overlay');
    const buttonInput = w.find('input[readonly]').element as HTMLInputElement;
    const saveButton = w.findAll('button').find(b => b.text() === 'Save')!.element as HTMLButtonElement;

    saveButton.focus();
    await overlay.trigger('keydown', { key: 'Tab' });
    expect(document.activeElement).toBe(buttonInput);

    buttonInput.focus();
    await overlay.trigger('keydown', { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(saveButton);
    w.unmount();
  });
});
