/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import StatusStrip from '../../../renderer/components/sidebar/StatusStrip.vue';
import type { PcStats } from '../../../src/types/pc-stats';

const HISTORY = [...Array<null>(21).fill(null), 0, 40, 100];
const meter = (percent: number, alert = false) => ({ percent, alert, history: HISTORY });

/** The preload side: one answer to the read, plus updates pushed at will. */
function fakePreload(read: () => Promise<PcStats>) {
  const listeners = new Set<(stats: PcStats) => void>();
  (window as any).gamepadCli = {
    pcStatsGet: read,
    onPcStatsChanged: (cb: (stats: PcStats) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
  return { listeners, push: async (stats: PcStats) => { listeners.forEach(cb => cb(stats)); await flushPromises(); } };
}

let strip: VueWrapper | undefined;
async function mountStrip(): Promise<VueWrapper> {
  strip = mount(StatusStrip, { props: { gamepadCount: 1, totalSessions: 5, activeSessions: 2 } });
  await flushPromises();
  return strip;
}
const labels = (w: VueWrapper) => w.findAll('.pc-stat').map(item => item.attributes('aria-label'));
const showing = (w: VueWrapper, name: string) =>
  w.findAll('.pc-stat').find(item => item.attributes('aria-label')!.startsWith(name))!.classes();

describe('PC stats in the status strip', () => {
  const originalApi = (window as any).gamepadCli;
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    strip?.unmount();
    strip = undefined;
    (window as any).gamepadCli = originalApi;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('shows no value it does not have', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const preload = fakePreload(() => Promise.reject(new Error('no handler')));
    const w = await mountStrip();
    expect(w.text()).not.toContain('%');
    expect(w.text()).toContain('5 sessions');

    await preload.push({ cpu: null, ram: meter(61), disks: [] });
    expect(labels(w)).toEqual(['RAM 61 percent']);
  });

  it('keeps an update that came in before the first read was answered, and unsubscribes', async () => {
    let answer!: (stats: PcStats) => void;
    const preload = fakePreload(() => new Promise(resolve => { answer = resolve; }));
    const w = await mountStrip();
    await preload.push({ cpu: meter(50), ram: null, disks: [] });
    answer({ cpu: meter(10), ram: null, disks: [] });
    await flushPromises();
    expect(labels(w)).toEqual(['CPU 50 percent']);

    w.unmount();
    expect(preload.listeners.size).toBe(0);
  });

  it('draws 24 slots and tells a missing one from a real 0', async () => {
    fakePreload(() => Promise.resolve({ cpu: meter(100), ram: null, disks: [] }));
    const notches = (await mountStrip()).findAll('.pc-stat__notch');
    expect(notches).toHaveLength(24);
    expect(notches.filter(n => n.classes('pc-stat__notch--empty'))).toHaveLength(21);
    expect(notches.slice(-3).map(n => (n.element as HTMLElement).style.height)).toEqual(['0%', '40%', '100%']);
  });

  it('flashes CPU and a disk for as long as the core flags them, whatever the percent', async () => {
    const preload = fakePreload(() => Promise.resolve({
      cpu: meter(97, true),
      ram: meter(90),
      disks: [{ name: 'C:', percent: 90, alert: true }],
    }));
    const w = await mountStrip();
    for (const off of [false, true, false, true]) {
      for (const name of ['CPU', 'C:']) {
        expect(showing(w, name)).toContain('pc-stat--alert');
        expect(showing(w, name).includes('pc-stat--flash-off')).toBe(off);
      }
      expect(showing(w, 'RAM')).toEqual(['pc-stat', 'pc-stat--graph']);
      await vi.advanceTimersByTimeAsync(1_000);
    }

    await preload.push({ cpu: meter(20), ram: meter(90), disks: [{ name: 'C:', percent: 90, alert: false }] });
    expect(w.find('.pc-stat--alert, .pc-stat--flash-off').exists()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows every disk in order, by letter and percent only', async () => {
    const disks = ['C:', 'D:', 'E:', 'F:', 'G:', 'H:'].map((name, i) => ({ name, percent: 10 * i, alert: false }));
    fakePreload(() => Promise.resolve({ cpu: meter(23), ram: meter(61), disks }));
    const w = await mountStrip();
    expect(w.findAll('.pc-stat').map(item => item.text())).toEqual(
      ['CPU23%', 'RAM61%', 'C:0%', 'D:10%', 'E:20%', 'F:30%', 'G:40%', 'H:50%'],
    );
    expect(w.findAll('.pc-stat__graph')).toHaveLength(2);
  });
});
