/**
 * User task detail — checklist ticking, adding, and the back-to-listing flow.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import type { UserTask } from '../src/types/user-task.js';

const store = { check: vi.fn(async () => ({})), update: vi.fn(async () => ({})), remove: vi.fn(), readAttachment: vi.fn(), openAttachment: vi.fn() };
vi.mock('../renderer/stores/user-tasks.js', () => ({ useUserTasksStore: () => store }));
vi.mock('../renderer/composables/useRecycleBin.js', () => ({
  useRecycleBin: () => ({ entries: { value: [] }, ensureSubscribed: vi.fn(), restore: vi.fn() }),
}));

const { default: UserTaskDetail } = await import('../renderer/components/dock/UserTaskDetail.vue');

const task = (over: Partial<UserTask> = {}): UserTask => ({
  id: 't1', title: 'Test pairing', body: 'short', author: { kind: 'user' }, urgent: false, attachments: [],
  checklist: [{ id: 'a', text: 'Install', doneAt: 5 }, { id: 'b', text: 'Scan' }], createdAt: 1, updatedAt: 1, ...over,
});
const mountDetail = (t = task()) => mount(UserTaskDetail, { props: { task: t, projectName: 'helm', tint: 2 } });

describe('UserTaskDetail', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('saves an edited description with a plain, IPC-cloneable patch', async () => {
    const w = mountDetail();
    await w.findAll('button').find(b => b.text() === 'Edit')!.trigger('click');
    await w.find('.utd__textarea').setValue('new details');
    await w.findAll('button').find(b => b.text() === 'Save')!.trigger('click');
    await flushPromises();
    const [, patch] = store.update.mock.calls[0] as unknown as [string, object];
    expect(patch).toMatchObject({ body: 'new details', checklist: [{ id: 'a', text: 'Install' }, { id: 'b', text: 'Scan' }] });
    // Electron IPC structured-clones the patch; a Vue reactive proxy throws "could not be cloned".
    expect(() => structuredClone(patch)).not.toThrow();
  });
});
