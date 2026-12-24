/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { useAppStore } from '../../../renderer/stores/app.js';
import MemoryScreen from '../../../renderer/components/panels/MemoryScreen.vue';
import {
  disposeMemoryChangedSubscription,
  memoryScreenState,
  setMemoryTimelineRange,
} from '../../../renderer/memories/memory-screen.js';

const openPlanRef = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/plans/plan-screen.js', () => ({ openPlanRef }));

const summary = (id: string, tldr: string, createdAt = 1) => ({
  id,
  tldr,
  createdAt,
  updatedAt: createdAt + 1,
  attachmentCount: 0,
});

function mountScreen() {
  return mount(MemoryScreen, {
    global: {
      stubs: {
        ConfirmDialog: true,
        MemoryDetailPopOutWindow: true,
      },
    },
  });
}

describe('MemoryScreen shared-primitives anatomy', () => {
  beforeEach(() => {
    disposeMemoryChangedSubscription();
    const store = useAppStore();
    store.setActiveSessionId('session-1');
    memoryScreenState.summaries = [];
    memoryScreenState.searchQuery = '';
    memoryScreenState.selectedId = null;
    memoryScreenState.detail = null;
    memoryScreenState.forest = null;
    memoryScreenState.matchedIds = [];
    memoryScreenState.timelinePreset = '30d';
    memoryScreenState.timelineStart = null;
    memoryScreenState.timelineEnd = null;
    memoryScreenState.loading = false;
    memoryScreenState.kindFilter = '';
    window.helm = {
      memory: {
        memoryList: vi.fn().mockResolvedValue([]),
        memoryGet: vi.fn().mockResolvedValue(null),
        memoryGraph: vi.fn().mockResolvedValue({ rootId: '', graphDepth: 1, entries: [] }),
        memoryGraphAll: vi.fn().mockResolvedValue({ records: [], edges: [] }),
      },
      events: { onMemoryChanged: vi.fn(() => vi.fn()) },
    } as any;
  });

  it('shows why a note is believed, and opens the plans that wrote and verified it', async () => {
    const record = {
      ...summary('fact', 'The timer stops'), kind: 'fact', content: 'body', attachments: [],
      evidence: { quote: '3 of 3 runs', source: 'bench log' }, scope: 'Windows', files: ['src/a.ts'],
      planId: 'plan-gone', verifiedAt: 5, verifiedByPlanId: 'plan-check', verifiedBySessionId: 's',
    };
    const planGetItem = vi.fn(async (id: string) => (id === 'plan-check' ? { id, humanId: 'P-7', title: 'Check the timer', dirPath: 'x' } : null));
    window.helm.plans = { planGetItem } as any;
    window.helm.memory.memoryList = vi.fn().mockResolvedValue([record]);
    window.helm.memory.memoryGet = vi.fn().mockResolvedValue(record);
    const wrapper = mountScreen();
    await flushPromises();
    await wrapper.find('.memory-row').trigger('click');
    await flushPromises();

    const note = wrapper.find('.memory-detail-pane .memory-note');
    for (const text of ['Fact', '3 of 3 runs', 'bench log', 'Windows', 'src/a.ts', 'Last verified', 'P-7 Check the timer', 'Plan no longer exists']) {
      expect(note.text()).toContain(text);
    }
    expect(note.text()).not.toContain('Try again when');
    memoryScreenState.detailVisible = true;
    await note.find('button.memory-note-plan').trigger('click');
    expect(openPlanRef).toHaveBeenCalledWith('plan-check');
    expect(memoryScreenState.detailVisible).toBe(false);
    wrapper.unmount();
  });

  it('shows the time a holder has left, and opens a stuck note for the shown session', async () => {
    const at = Date.now();
    const base = { id: 'q', kind: 'question', tldr: 'Why', content: '', createdAt: 1, updatedAt: 1, attachments: [] };
    const memoryReopen = vi.fn().mockRejectedValueOnce(new Error('no')).mockResolvedValue(undefined);
    Object.assign(window.helm.memory, {
      memoryReopen,
      memoryList: vi.fn().mockResolvedValue([summary('q', 'Why')]),
      memoryGet: vi.fn().mockResolvedValue({ ...base, taken: { sessionId: 'gone', at: at - 4 * 60_000 } }),
    });
    (window.helm as any).config = { configGetNotePool: vi.fn().mockResolvedValue({ warnMinutes: 5, releaseMinutes: 10 }) };
    const wrapper = mountScreen();
    await flushPromises();
    await wrapper.find('.memory-row').trigger('click');
    await flushPromises();
    expect(wrapper.find('.memory-note').text()).toContain('Session gone, 6 min left');

    memoryScreenState.detail = { ...base, emptyReturns: 3, stuck: { by: 'gone', at } } as any;
    await nextTick();
    const button = wrapper.findAll('.memory-note button').find((item) => item.text() === 'Let sessions take it again')!;
    await button.trigger('click');
    await flushPromises();
    expect(wrapper.find('.memory-note [role="alert"]').exists()).toBe(true);
    await button.trigger('click');
    await flushPromises();
    expect(memoryReopen).toHaveBeenLastCalledWith('q', 'session-1');
    expect(wrapper.find('.memory-note [role="alert"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('counts what is left to check, and shows why a note is wrong with a way back', async () => {
    const at = Date.now();
    const old = summary('old', 'Old setting');
    const records = [
      old, { ...summary('run', 'A run'), agentRun: true }, { ...summary('sum', 'Overview'), summary: true },
      { ...summary('bad', 'Bad setting'), kind: 'unchecked', wrong: true }, { ...summary('fact', 'Checked'), kind: 'fact' },
    ];
    const memoryPutBack = vi.fn().mockResolvedValue(undefined);
    Object.assign(window.helm.memory, {
      memoryPutBack,
      memoryList: vi.fn().mockResolvedValue(records),
      memoryGet: vi.fn().mockResolvedValue({
        id: 'bad', tldr: 'Bad setting', content: '', createdAt: 1, updatedAt: 1, attachments: [],
        wrong: { reason: 'the setting is gone', at, sessionId: 'gone' },
      }),
    });
    const wrapper = mountScreen();
    await flushPromises();
    expect(wrapper.text()).toContain('5 memories, 1 unchecked left');
    const filter = wrapper.find('select[aria-label="Memory kind"]');
    const titles = () => wrapper.findAll('.memory-row-title').map((row) => row.text());
    await filter.setValue('unchecked');
    expect(titles()).toEqual(['Old setting']);
    await filter.setValue('wrong');
    expect(titles()).toEqual(['Bad setting']);

    await wrapper.find('.memory-row').trigger('click');
    await flushPromises();
    expect(wrapper.find('.memory-note').text()).toMatch(/the setting is gone.*Session gone/s);
    await wrapper.findAll('.memory-note button').find((item) => item.text() === 'Put back')!.trigger('click');
    expect(memoryPutBack).toHaveBeenCalledWith('bad', 'session-1');
    wrapper.unmount();
  });

  it('intersects text and date filters in the timeline list and histogram', async () => {
    const records = [
      summary('older', 'Older memory', 1),
      summary('middle', 'Middle memory', 2),
      summary('newest', 'Newest memory', 3),
    ];
    window.helm.memory.memoryList = vi.fn().mockResolvedValue(records);
    window.helm.memory.memoryGraphAll = vi.fn().mockResolvedValue({ records, edges: [] });
    const wrapper = mountScreen();
    await flushPromises();

    memoryScreenState.searchQuery = 'memory';
    memoryScreenState.matchedIds = ['older', 'middle'];
    setMemoryTimelineRange(2, 3);
    await nextTick();

    expect(wrapper.findAll('.memory-row')).toHaveLength(1);
    expect(wrapper.find('.memory-row').text()).toContain('Middle memory');
    expect(wrapper.findAll('.memory-bar').reduce((sum, bar) => {
      const label = bar.attributes('aria-label') ?? '';
      return sum + (label.includes(': 1 memory') ? 1 : 0);
    }, 0)).toBe(1);
    wrapper.unmount();
  });

  it('selects a memory from its list row and shows its detail', async () => {
    const records = [summary('first', 'First memory'), summary('second', 'Second memory', 3)];
    window.helm.memory.memoryList = vi.fn().mockResolvedValue(records);
    window.helm.memory.memoryGraphAll = vi.fn().mockResolvedValue({ records, edges: [] });
    window.helm.memory.memoryGet = vi.fn().mockResolvedValue({
      id: 'second', tldr: 'Second memory', content: '', createdAt: 3, updatedAt: 4, attachments: [],
    });

    const wrapper = mountScreen();
    await flushPromises();
    await wrapper.findAll('.memory-row')[0].trigger('click');
    await flushPromises();

    expect(wrapper.find('.memory-row.selected').text()).toContain('Second memory');
    expect(wrapper.find('.memory-detail-title').text()).toBe('Second memory');
    wrapper.unmount();
  });
});
