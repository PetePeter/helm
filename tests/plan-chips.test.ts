/**
 * Plan chips — current component and store behavior.
 *
 * @vitest-environment jsdom
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { setPlanEditorOpener, useChipBarStore } from '../renderer/stores/chip-bar.js';
import { state } from '../renderer/state.js';

const mockShowPlanInEditor = vi.fn();
const mockHideItemEditor = vi.fn();
const mockDeliverBulkText = vi.fn();

vi.mock('../renderer/stores/item-editor-registry.js', () => ({
  showItemEditor: vi.fn(),
  hideItemEditor: (...args: unknown[]) => mockHideItemEditor(...args),
}));

vi.mock('../renderer/paste-handler.js', () => ({
  deliverBulkText: (...args: unknown[]) => mockDeliverBulkText(...args),
}));

describe('Plan chip store integration', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    state.sessions = [
      {
        id: 'session-1',
        name: 'My Session',
        cliType: 'claude-code',
        processId: 1,
        workingDir: '/test/dir',
      },
    ];
    state.activeSessionId = 'session-1';
    state.planCodingCounts.clear();
    state.planStartableCounts.clear();
    setPlanEditorOpener(mockShowPlanInEditor);

    (globalThis as typeof globalThis & { window: any }).window = {
      gamepadCli: {
        draftList: vi.fn().mockResolvedValue([]),
        planDoingForSession: vi.fn().mockResolvedValue([]),
        planGetAllDoingForDir: vi.fn().mockResolvedValue([
          { id: 'blocked-1', title: 'Waiting on API', status: 'blocked', sessionId: 'session-1' },
          { id: 'question-1', title: 'Need answer', status: 'blocked', sessionId: 'session-2' },
        ]),
        planStartableForDir: vi.fn().mockResolvedValue([
          { id: 'start-1', title: 'Ready to start', status: 'ready' },
        ]),
        configGetChipbarActions: vi.fn().mockResolvedValue({ actions: [], inboxDir: '' }),
        planGetItem: vi.fn().mockResolvedValue({
          id: 'start-1',
          title: 'Ready to start',
          description: 'Task desc',
          status: 'ready',
          sessionId: 'session-1',
        }),
        planUpdate: vi.fn().mockResolvedValue(undefined),
        planSetState: vi.fn().mockResolvedValue(undefined),
        planDelete: vi.fn().mockResolvedValue(undefined),
        planComplete: vi.fn().mockResolvedValue(undefined),
        planApply: vi.fn().mockResolvedValue(undefined),
        writeTempContent: vi.fn().mockResolvedValue({ success: true, path: '/tmp/task.txt' }),
      },
    };
  });

  it('a claimed plan stays coding after switching sessions away and back', async () => {
    const store = useChipBarStore();
    state.sessions.push({ id: 'session-2', name: 'Other', cliType: 'claude-code', processId: 2, workingDir: '/other' });
    window.gamepadCli.planGetAllDoingForDir.mockImplementation(async (dir: string) => (
      dir === '/test/dir' ? [{ id: 'claimed-1', humanId: 'P-1', title: 'Claimed', status: 'coding' }] : []
    ));
    window.gamepadCli.planStartableForDir.mockResolvedValue([]);

    await store.refresh('session-1');
    state.activeSessionId = 'session-2';
    await store.refresh('session-2');
    state.activeSessionId = 'session-1';
    await store.refresh('session-1');

    expect(store.plans).toEqual([expect.objectContaining({ id: 'claimed-1', status: 'coding' })]);
  });

  it('does not assign active session ownership when saving chip plans as review', async () => {
    const store = useChipBarStore();
    await store.refresh('session-1');
    await store.openPlan('start-1');

    const callbacks = mockShowPlanInEditor.mock.calls[0][2];
    await callbacks.onSave({
      title: 'Ready to start',
      description: 'Task desc',
      status: 'review',
    });

    expect(window.gamepadCli.planSetState).toHaveBeenCalledWith('start-1', 'review', undefined);
  });

  it('saves chip plans as done through completion notes', async () => {
    const store = useChipBarStore();
    window.gamepadCli.planGetItem.mockResolvedValue({
      id: 'start-1',
      title: 'Ready to start',
      description: 'Task desc',
      status: 'review',
      sessionId: 'session-1',
    });

    await store.refresh('session-1');
    await store.openPlan('start-1');

    const callbacks = mockShowPlanInEditor.mock.calls[0][2];
    await callbacks.onSave({
      title: 'Ready to start',
      description: 'Task desc',
      status: 'done',
      stateInfo: 'Reviewed and completed',
    });

    expect(window.gamepadCli.planComplete).toHaveBeenCalledWith('start-1', 'Reviewed and completed');
    expect(window.gamepadCli.planSetState).not.toHaveBeenCalled();
  });
});
