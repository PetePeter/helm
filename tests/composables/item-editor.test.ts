import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  planScreenState: {
    items: [] as Array<{ id: string; title: string; humanId?: string; type?: 'bug' | 'feature' | 'research'; status?: 'planning' | 'ready' | 'coding' | 'review' | 'blocked' | 'done' }>,
    sequences: [] as Array<{ id: string; title: string }>,
  },
}));

vi.mock('../../renderer/plans/plan-screen.js', () => ({ planScreenState: mocks.planScreenState }));
import { useItemEditor } from '../../renderer/composables/useItemEditor.js';

describe('useItemEditor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.planScreenState.items = [];
    mocks.planScreenState.sequences = [];
  });

  it('opens plan mode with expected state and delegates plan actions', () => {
    const onApply = vi.fn();
    const editor = useItemEditor();

    editor.openPlanEditor('s1', {
      id: 'p1',
      title: 'Plan title',
      description: 'Plan body',
      status: 'ready',
      stateInfo: 'go',
      type: 'feature',
      humanId: 'P-0001',
      createdAt: 10,
      stateUpdatedAt: 20,
      completionNotes: 'notes',
    }, { onApply });
    editor.onPlanApply();

    expect(editor.itemEditorVisible.value).toBe(false);
    expect(editor.itemEditorPlanId.value).toBeNull();
    expect(editor.itemEditorLabel.value).toBe('Plan title');
    expect(editor.itemEditorPlanHumanId.value).toBe('P-0001');
    expect(onApply).toHaveBeenCalled();
  });

});
