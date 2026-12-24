/**
 * SchedulerSection component tests.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import SchedulerSection from '../../../renderer/components/sidebar/SchedulerSection.vue';

const mockScheduledTaskList = vi.fn();
const mockOffChanged = vi.fn();

const task = {
  id: 'task-1',
  title: 'Daily check',
  planIds: [],
  initialPrompt: 'status',
  cliType: 'codex',
  scheduledTime: new Date(2026, 4, 4, 10, 0, 0),
  dirPath: 'X:\\coding\\gamepad-cli-hub',
  status: 'pending',
  createdAt: Date.now(),
};

describe('SchedulerSection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 4, 4, 9, 0, 0));
    mockScheduledTaskList.mockReset().mockResolvedValue([task]);
    mockOffChanged.mockReset();
    (window as any).gamepadCli = {
      scheduledTaskList: mockScheduledTaskList,
      onScheduledTaskChanged: vi.fn(() => mockOffChanged),
    };
  });

  it('lists every active schedule, matching the total count', async () => {
    mockScheduledTaskList.mockResolvedValue([
      task,
      { ...task, id: 'task-2', title: 'Second' },
      { ...task, id: 'task-3', title: 'Third' },
      { ...task, id: 'task-4', title: 'Fourth' },
      { ...task, id: 'task-5', title: 'Fifth' },
    ]);

    const wrapper = mount(SchedulerSection, { props: { collapsed: false } });
    await flushPromises();

    expect(wrapper.find('.scheduler-total-count').text()).toBe('5');
    expect(wrapper.findAll('.scheduler-row')).toHaveLength(5);
    wrapper.unmount();
    vi.useRealTimers();
  });

  it('marks every acting control focusable so the gamepad can walk the pane', async () => {
    const wrapper = mount(SchedulerSection, { props: { collapsed: false } });
    await flushPromises();

    const focusIds = wrapper.findAll('.focusable').map(el => el.attributes('data-focus-id'));
    expect(focusIds).toEqual([
      'scheduler:new',
      'scheduler:history',
      'scheduler:schedules',
      'scheduler:edit:task-1',
      'scheduler:delete:task-1',
    ]);
    // The inert row body stays out of the focus walk — it has nothing to activate.
    expect(wrapper.find('.scheduler-row').classes()).not.toContain('focusable');

    wrapper.unmount();
    vi.useRealTimers();
  });
});
