/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import ContextRing from '../../../renderer/components/sidebar/ContextRing.vue';
import type { SessionQuotaUsageSnapshot } from '../../../src/types/session.js';

const now = Date.UTC(2026, 10, 10, 12, 0, 0);
const MIN = 60_000;

function quota(fiveHourUsed: number, weeklyUsed: number, measuredAtEpochMs = now): SessionQuotaUsageSnapshot {
  return {
    fiveHour: { usedPercent: fiveHourUsed, resetsAtEpochMs: now + (3 * 60 + 12) * MIN },
    weekly: { usedPercent: weeklyUsed, resetsAtEpochMs: now + (6 * 24 + 4) * 60 * MIN },
    measuredAtEpochMs,
  };
}

async function hoverCard(quotaUsage: SessionQuotaUsageSnapshot | null) {
  const wrapper = mount(ContextRing, {
    attachTo: document.body,
    props: { activityLevel: 'idle', quotaUsage, contextHistory: [{ at: now, tokens: 1000 }], contextUsage: { tokens: 1000, window: 200_000 } },
  });
  await wrapper.trigger('mouseenter');
  return wrapper;
}

describe('ContextRing hover card quota rows', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
  afterEach(() => { vi.useRealTimers(); document.body.innerHTML = ''; });

  it('shows context, 5h and weekly as % used with reset times and levels', async () => {
    const wrapper = await hoverCard(quota(92, 6));
    const all = document.querySelectorAll('.usage-row');
    expect(all).toHaveLength(3);
    expect(all[0].textContent).toContain('Context');
    expect(all[0].textContent).toContain('1%');
    const rows = document.querySelectorAll('.usage-row--fiveHour, .usage-row--weekly');
    expect(rows[0].textContent).toContain('5h');
    expect(rows[0].textContent).toContain('92%');
    expect(rows[0].textContent).toContain('resets in 3h 12m');
    expect(rows[0].classList.contains('level-hot')).toBe(true);
    expect((rows[0].querySelector('.usage-row__fill') as HTMLElement).style.width).toBe('92%');
    expect(rows[1].textContent).toContain('Week');
    expect(rows[1].textContent).toContain('6%');
    expect(rows[1].textContent).toContain('resets in 6d 4h');
    expect(rows[1].classList.contains('level-ok')).toBe(true);
    wrapper.unmount();
  });

  it('shows the burn rate, flags one that runs out before reset, and draws the graph', async () => {
    const usage = { ...quota(70, 6), history: [{ at: now - 60 * MIN, fiveHour: 60, weekly: 6 }] };
    const wrapper = await hoverCard(usage);
    const rows = document.querySelectorAll('.usage-row--fiveHour, .usage-row--weekly');
    expect(rows[0].textContent).toContain('runs out 12m before reset');
    expect(rows[0].querySelector('.usage-row__burn--hot')).not.toBeNull();
    expect(rows[1].textContent).toContain('lasts past reset');
    expect(document.querySelectorAll('.usage-chart polyline')).toHaveLength(3);
    wrapper.unmount();
  });

  it('hides quota rows when no quota has ever been read', async () => {
    const none = await hoverCard(null);
    expect(document.querySelectorAll('.usage-row--fiveHour, .usage-row--weekly')).toHaveLength(0);
    expect(document.querySelector('.usage-asof')).toBeNull();
    none.unmount();
  });

  it('keeps showing an old reading, marked as of its time, without a burn rate', async () => {
    const old = { ...quota(10, 20, now - 60 * MIN), history: [{ at: now - 90 * MIN, fiveHour: 5, weekly: 20 }] };
    const wrapper = await hoverCard(old);
    const rows = document.querySelectorAll('.usage-row--fiveHour, .usage-row--weekly');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('10%');
    expect(rows[0].querySelector('.usage-row__burn--hot')).toBeNull();
    expect(rows[0].textContent).not.toContain('before reset');
    expect(document.querySelector('.usage-asof')?.textContent).toMatch(/as of \d{1,2}[:.]\d{2}/i);
    expect(wrapper.classes()).toContain('is-stale');
    wrapper.unmount();
  });

  it('does not mark a recent reading stale', async () => {
    const wrapper = await hoverCard(quota(10, 20, now - MIN));
    expect(document.querySelector('.usage-asof')).toBeNull();
    expect(wrapper.classes()).not.toContain('is-stale');
    wrapper.unmount();
  });

  it('shows a window that has reset as unknown while the other stays', async () => {
    const usage = quota(10, 20, now - 6 * 60 * MIN);
    usage.fiveHour.resetsAtEpochMs = now - MIN; // the 5h window ended after this reading
    const wrapper = await hoverCard(usage);
    const rows = document.querySelectorAll('.usage-row--fiveHour, .usage-row--weekly');
    expect(rows[0].textContent).toContain('5h');
    expect(rows[0].textContent).toContain('unknown');
    expect(rows[0].textContent).not.toContain('10%');
    expect((rows[0].querySelector('.usage-row__fill') as HTMLElement).style.width).toBe('0%');
    expect(rows[1].textContent).toContain('20%');
    const arcs = wrapper.findAll('.quota-ring__arc');
    expect(arcs).toHaveLength(1);
    expect(wrapper.findAll('.quota-ring__track--unknown')).toHaveLength(1);
    wrapper.unmount();
  });

  it('ages a shown reading into stale as the clock moves, with no new data', async () => {
    const wrapper = await hoverCard(quota(10, 20, now));
    expect(wrapper.classes()).not.toContain('is-stale');
    vi.advanceTimersByTime(20 * MIN);
    await wrapper.vm.$nextTick();
    expect(wrapper.classes()).toContain('is-stale');
    wrapper.unmount();
  });

  it('does not re-render on a clock tick unless something visible changed', async () => {
    let renders = 0;
    const wrapper = mount(ContextRing, {
      props: { activityLevel: 'idle', quotaUsage: quota(10, 20, now), contextUsage: { tokens: 1000, window: 200_000 } },
      global: { mixins: [{ updated() { renders++; } }] },
    });
    await wrapper.vm.$nextTick();
    renders = 0;

    vi.advanceTimersByTime(60_000); // two ticks, still fresh
    await wrapper.vm.$nextTick();
    expect(renders).toBe(0);

    vi.advanceTimersByTime(15 * MIN); // crosses into stale
    await wrapper.vm.$nextTick();
    expect(renders).toBeGreaterThan(0);
    expect(wrapper.classes()).toContain('is-stale');
    wrapper.unmount();
  });

  it('keeps a whole-pixel gap between the quota ring and the context ring', () => {
    for (const size of [14, 16]) {
      const wrapper = mount(ContextRing, { props: { activityLevel: 'idle', size, quotaUsage: quota(10, 10), contextUsage: { tokens: 1000, window: 200_000 } } });
      const thickness = Number(wrapper.attributes('style')!.match(/--ring-thickness: (\d+)px/)![1]);
      const quotaRadius = Number(wrapper.find('.quota-ring__arc').attributes('d')!.match(/ A([\d.]+)/)![1]);
      const gap = quotaRadius - thickness / 2 - size / 2;
      expect(gap).toBeGreaterThanOrEqual(2);
      expect(Number.isInteger(gap)).toBe(true);
      wrapper.unmount();
    }
  });
});
