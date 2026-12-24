/**
 * ScheduledTasksTab component tests.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia } from 'pinia';
import ScheduledTasksTab from '../../../renderer/components/settings/pages/ScheduledTasksTab.vue';
import QuickSpawnModal from '../../../renderer/components/modals/QuickSpawnModal.vue';
import DirPickerModal from '../../../renderer/components/modals/DirPickerModal.vue';
import { useModalStack } from '../../../renderer/composables/useModalStack.js';
import { state } from '../../../renderer/state.js';

const mockScheduledTaskList = vi.fn();
const mockScheduledTaskCreate = vi.fn();
const mockScheduledTaskUpdate = vi.fn();
const mockScheduledTaskCancel = vi.fn();
const mockConfigGetCliTypes = vi.fn();
const mockConfigGetWorkingDirs = vi.fn();
const mockSessionGetAll = vi.fn();
const mockToolsGetAll = vi.fn();

function mountTab() {
  return mount(ScheduledTasksTab, { global: { plugins: [createPinia()] } });
}

describe('ScheduledTasksTab', () => {
  const modalStack = useModalStack();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 3, 29, 9, 15, 0, 0));
    modalStack.clear();
    mockScheduledTaskList.mockReset().mockResolvedValue([]);
    mockScheduledTaskCreate.mockReset().mockResolvedValue({
      id: 'task-new',
      title: 'Task',
      planIds: [],
      initialPrompt: 'Prompt',
      cliType: 'codex',
      scheduledTime: new Date(2026, 3, 29, 10, 0, 0, 0),
      dirPath: 'X:\\coding\\gamepad-cli-hub',
      status: 'pending',
      createdAt: Date.now(),
    });
    mockScheduledTaskUpdate.mockReset().mockResolvedValue(null);
    mockScheduledTaskCancel.mockReset().mockResolvedValue(true);
    mockConfigGetCliTypes.mockReset().mockResolvedValue(['codex', 'claude-code']);
    mockConfigGetWorkingDirs.mockReset().mockResolvedValue([
      { name: 'Hub', path: 'X:\\coding\\gamepad-cli-hub' },
    ]);
    mockToolsGetAll.mockReset().mockResolvedValue({
      cliTypes: {
      },
    });
    mockSessionGetAll.mockReset().mockResolvedValue([
      { id: 'sess-1', name: 'main', cliType: 'claude-code', workingDir: 'X:\\coding\\gamepad-cli-hub' },
      { id: 'sess-2', name: 'other', cliType: 'codex', workingDir: 'X:\\other\\project' },
    ]);

    // Path normalization is platform-sensitive and every fixture path here is
    // a Windows path, so pin the platform the renderer sees.
    (window as any).helmPlatform = 'win32';
    state.cliToolsCache = {};
    (window as any).sessionStore = {
      load: mockSessionGetAll,
    };
    (window as any).gamepadCli = {
      scheduledTaskList: mockScheduledTaskList,
      scheduledTaskCreate: mockScheduledTaskCreate,
      scheduledTaskUpdate: mockScheduledTaskUpdate,
      scheduledTaskCancel: mockScheduledTaskCancel,
      configGetCliTypes: mockConfigGetCliTypes,
      configGetWorkingDirs: mockConfigGetWorkingDirs,
      toolsGetAll: mockToolsGetAll,
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    modalStack.clear();
  });

  it('lists target sessions whose workingDir differs only by case or trailing slash', async () => {
    mockSessionGetAll.mockResolvedValue([
      { id: 'sess-1', name: 'main', cliType: 'claude-code', workingDir: 'x:\\coding\\gamepad-cli-hub' },
    ]);

    const wrapper = mountTab();
    await flushPromises();
    await wrapper.find('.st-create-action').trigger('click');
    await wrapper.findAll('.st-picker-btn')[0].trigger('click');
    await flushPromises();
    wrapper.findComponent(DirPickerModal).vm.$emit('select', 'X:\\coding\\gamepad-cli-hub\\');
    await wrapper.vm.$nextTick();

    const modeSelect = wrapper.findAll('select')[0];
    await modeSelect.setValue('direct');
    await flushPromises();

    const options = wrapper.findAll('option').filter((o) => o.attributes('value') === 'sess-1');
    expect(options).toHaveLength(1);
    expect(options[0].text()).toContain('main');
  });

  it('drops a target session that closes while the form is open', async () => {
    const wrapper = mountTab();
    await flushPromises();
    await wrapper.find('.st-create-action').trigger('click');
    await wrapper.findAll('.st-picker-btn')[0].trigger('click');
    await flushPromises();
    wrapper.findComponent(DirPickerModal).vm.$emit('select', 'X:\\coding\\gamepad-cli-hub');
    await wrapper.vm.$nextTick();
    await wrapper.findAll('select')[0].setValue('direct');
    await flushPromises();
    expect(wrapper.findAll('option').some((o) => o.attributes('value') === 'sess-1')).toBe(true);

    mockSessionGetAll.mockResolvedValue([
      { id: 'sess-2', name: 'other', cliType: 'codex', workingDir: 'X:\\other\\project' },
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();

    expect(wrapper.findAll('option').some((o) => o.attributes('value') === 'sess-1')).toBe(false);
  });

  it('preserves literal spaces in the scheduler prompt when creating a task', async () => {
    const wrapper = mountTab();
    await flushPromises();
    await wrapper.find('.st-create-action').trigger('click');

    const inputs = wrapper.findAll('.st-input');
    await inputs[0].setValue('Task');
    await wrapper.findAll('textarea')[1].setValue('  prompt with spaces  ');
    await inputs.find((input) => input.attributes('type') === 'datetime-local')?.setValue('2026-04-29T10:00');
    await wrapper.findAll('.st-picker-btn')[0].trigger('click');
    await flushPromises();
    wrapper.findComponent(DirPickerModal).vm.$emit('select', 'X:\\coding\\gamepad-cli-hub');
    await wrapper.findAll('.st-picker-btn')[1].trigger('click');
    await flushPromises();
    wrapper.findComponent(QuickSpawnModal).vm.$emit('select', 'codex');
    await wrapper.vm.$nextTick();

    await wrapper.find('.st-form-submit').trigger('click');
    await flushPromises();

    expect(mockScheduledTaskCreate).toHaveBeenCalledWith(expect.objectContaining({
      initialPrompt: '  prompt with spaces  ',
    }));
  });

  it('opens pending tasks for edit and saves through scheduledTaskUpdate', async () => {
    const task = {
      id: 'task-1',
      title: 'Original',
      planIds: [],
      initialPrompt: 'Original prompt',
      cliType: 'codex',
      scheduledTime: new Date(2026, 3, 29, 11, 0, 0, 0),
      dirPath: 'X:\\coding\\gamepad-cli-hub',
      status: 'pending',
      createdAt: Date.now(),
    };
    mockScheduledTaskList.mockResolvedValue([task]);
    mockScheduledTaskUpdate.mockResolvedValue({ ...task, title: 'Updated' });
    const wrapper = mountTab();
    await flushPromises();

    await wrapper.find('.st-task-edit').trigger('click');
    await wrapper.findAll('.st-input')[0].setValue('Updated');
    await wrapper.find('.st-form-submit').trigger('click');
    await flushPromises();

    expect(mockScheduledTaskUpdate).toHaveBeenCalledWith('task-1', expect.objectContaining({
      title: 'Updated',
      cliType: 'codex',
      dirPath: 'X:\\coding\\gamepad-cli-hub',
    }));
    expect(mockScheduledTaskCreate).not.toHaveBeenCalled();
  });

  it('lets an edited task discard its cadence without sending stale timing fields', async () => {
    const task = {
      id: 'task-1',
      title: 'Recurring task',
      planIds: [],
      initialPrompt: 'Prompt',
      cliType: 'codex',
      scheduledTime: new Date(2026, 3, 29, 11, 0, 0, 0),
      scheduleKind: 'interval',
      intervalMs: 60_000,
      dirPath: 'X:\\coding\\gamepad-cli-hub',
      status: 'pending',
      createdAt: Date.now(),
    };
    mockScheduledTaskList.mockResolvedValue([task]);
    mockScheduledTaskUpdate.mockResolvedValue({ ...task, scheduleKind: 'none' });
    const wrapper = mount(ScheduledTasksTab, {
      props: { popup: true, initialEditTaskId: 'task-1' },
    });
    await flushPromises();

    const scheduleSelect = wrapper.findAll('select').find((select) =>
      select.findAll('option').some((option) => option.attributes('value') === 'none'),
    )!;
    await scheduleSelect.setValue('none');
    expect(wrapper.find('input[type="datetime-local"]').exists()).toBe(false);
    await wrapper.find('.st-form-submit').trigger('click');
    await flushPromises();

    const updates = mockScheduledTaskUpdate.mock.calls[0][1];
    expect(updates).toMatchObject({ scheduleKind: 'none' });
    expect(updates).not.toHaveProperty('scheduledTime');
    expect(updates).not.toHaveProperty('intervalMs');
  });

  it('shows an unscheduled task and requires a fresh time before re-enabling it', async () => {
    const task = {
      id: 'task-1',
      title: 'Paused task',
      planIds: [],
      initialPrompt: 'Prompt',
      cliType: 'codex',
      scheduledTime: new Date(2026, 3, 29, 9, 0, 0, 0),
      scheduleKind: 'none',
      dirPath: 'X:\\coding\\gamepad-cli-hub',
      status: 'pending',
      createdAt: Date.now(),
    };
    mockScheduledTaskList.mockResolvedValue([task]);
    mockScheduledTaskUpdate.mockResolvedValue({ ...task, scheduleKind: 'once' });
    const wrapper = mountTab();
    await flushPromises();

    expect(wrapper.find('.badge').text()).toBe('Unscheduled');
    expect(wrapper.find('.st-task-countdown').exists()).toBe(false);
    await wrapper.find('.st-task-edit').trigger('click');

    const scheduleSelect = wrapper.findAll('select').find((select) =>
      select.findAll('option').some((option) => option.attributes('value') === 'none'),
    )!;
    expect((scheduleSelect.element as HTMLSelectElement).value).toBe('none');
    await scheduleSelect.setValue('once');

    const timeInput = wrapper.find('input[type="datetime-local"]');
    expect((timeInput.element as HTMLInputElement).value).toBe('');
    expect(wrapper.find('.st-form-submit').attributes('disabled')).toBeDefined();
    await timeInput.setValue('2026-04-29T11:00');
    await wrapper.find('.st-form-submit').trigger('click');
    await flushPromises();

    expect(mockScheduledTaskUpdate).toHaveBeenCalledWith('task-1', expect.objectContaining({
      scheduleKind: 'once',
      scheduledTime: new Date(2026, 3, 29, 11, 0, 0, 0),
    }));
  });

  it('cloning an unscheduled task starts a new one-off schedule with a fresh time', async () => {
    const task = {
      id: 'task-1', title: 'Paused task', planIds: [], initialPrompt: 'Prompt', cliType: 'codex',
      scheduledTime: new Date(2026, 3, 28, 9, 0, 0, 0), scheduleKind: 'none',
      dirPath: 'X:\\coding\\gamepad-cli-hub', status: 'pending', createdAt: Date.now(),
    };
    mockScheduledTaskList.mockResolvedValue([task]);
    const wrapper = mount(ScheduledTasksTab, { props: { popup: true, initialEditTaskId: task.id } });
    await flushPromises();

    await wrapper.findAll('button').find((button) => button.text() === 'Clone')!.trigger('click');

    const scheduleSelect = wrapper.findAll('select').find((select) =>
      select.findAll('option').some((option) => option.text() === 'Once'),
    )!;
    expect((scheduleSelect.element as HTMLSelectElement).value).toBe('once');
    expect((wrapper.find('input[type="datetime-local"]').element as HTMLInputElement).value).toBe('2026-04-29T10:00');
    wrapper.unmount();
  });

  it('shows feedback when re-enabling an unscheduled task with a past time', async () => {
    const task = {
      id: 'task-1', title: 'Paused task', planIds: [], initialPrompt: 'Prompt', cliType: 'codex',
      scheduledTime: new Date(2026, 3, 28, 9, 0, 0, 0), scheduleKind: 'none',
      dirPath: 'X:\\coding\\gamepad-cli-hub', status: 'pending', createdAt: Date.now(),
    };
    mockScheduledTaskList.mockResolvedValue([task]);
    const wrapper = mount(ScheduledTasksTab, { props: { popup: true, initialEditTaskId: task.id } });
    await flushPromises();
    await wrapper.findAll('select').find((select) =>
      select.findAll('option').some((option) => option.text() === 'Once'),
    )!.setValue('once');
    await wrapper.find('input[type="datetime-local"]').setValue('2026-04-29T09:00');
    await wrapper.find('.st-form-submit').trigger('click');

    expect(wrapper.find('[role="alert"]').text()).toMatch(/future/i);
    expect(mockScheduledTaskUpdate).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('disables creation for invalid cron expressions', async () => {
    const wrapper = mountTab();
    await flushPromises();
    await wrapper.find('.st-create-action').trigger('click');

    const scheduleSelect = wrapper.findAll('select').find(s =>
      s.findAll('option').some(o => o.text() === 'Cron calendar'),
    );
    await scheduleSelect!.setValue('cron');
    await wrapper.findAll('input[type="text"]').at(-1)!.setValue('invalid');
    await wrapper.vm.$nextTick();

    expect(wrapper.find('.st-cron-status--invalid').exists()).toBe(true);
    expect(wrapper.find('.st-form-submit').attributes('disabled')).toBeDefined();
  });
});
