/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import PlanArchiveView from '../../../renderer/components/panels/PlanArchiveView.vue';
import { archiveState } from '../../../renderer/plans/plan-archive-state.js';
import type { ArchiveRow } from '../../../src/session/archive-list.js';

describe('PlanArchiveView rejection details', () => {
  beforeEach(() => {
    archiveState.dirPath = '';
    archiveState.rows = [];
    archiveState.query = '';
    archiveState.selectedId = null;
    archiveState.expandedId = null;
    archiveState.loading = false;
    archiveState.error = '';
  });

  afterEach(() => {
    delete (window as any).helm;
  });

  it('marks rejected rows, shows an optional reason as text, and leaves ordinary rows unmarked', async () => {
    const reason = '<img src=x onerror=alert(1)> needs another review';
    const rows: ArchiveRow[] = [
      {
        kind: 'plan', id: 'rejected-with-reason', humanId: 'P-9014', title: 'Rejected with reason', body: '',
        archivedAt: 300, rejectedAt: 250, rejectionReason: reason,
      },
      {
        kind: 'plan', id: 'rejected-without-reason', humanId: 'P-9015', title: 'Rejected without reason', body: '',
        archivedAt: 200, rejectedAt: 190,
      },
      { kind: 'plan', id: 'ordinary', humanId: 'P-9016', title: 'Ordinary archive', body: '', archivedAt: 100 },
    ];
    const planArchiveList = vi.fn().mockResolvedValue(rows);
    (window as any).helm = {
      plans: { planArchiveList },
      events: { onPlanChanged: vi.fn(() => () => {}) },
    };

    const wrapper = mount(PlanArchiveView, { props: { dirPath: '/made-up/archive-project' } });
    await flushPromises();

    expect(planArchiveList).toHaveBeenCalledWith('/made-up/archive-project');
    expect(wrapper.findAll('.pa-rejected')).toHaveLength(2);
    expect(wrapper.findAll('.pa-rejection-reason')).toHaveLength(1);
    expect(wrapper.find('.pa-rejection-reason').text()).toBe(`Reason: ${reason}`);
    expect(wrapper.find('.pa-rejection-reason img').exists()).toBe(false);
    expect(wrapper.find('[data-archive-id="rejected-without-reason"] .pa-rejection-reason').exists()).toBe(false);
    expect(wrapper.find('[data-archive-id="ordinary"] .pa-rejected').exists()).toBe(false);
    wrapper.unmount();
  });
});
