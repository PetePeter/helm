/**
 * The recycle bin window's line about the session temp folders: when it measures and what it says.
 * Real modal and composables; only the IPC surface is faked.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import RecycleBinModal from '../../../renderer/components/sidebar/RecycleBinModal.vue';
import { useRecycleBin } from '../../../renderer/composables/useRecycleBin.js';
import { formatByteSize } from '../../../renderer/utils/byte-size.js';
import type { SessionTempUsage } from '../../../src/types/recycle-bin.js';

const ipc = vi.hoisted(() => ({
  recycleBinList: vi.fn(),
  recycleBinForget: vi.fn(),
  recycleBinTempUsage: vi.fn(),
}));

vi.mock('../../../renderer/ipc/clients.js', () => ({
  recycleBinClient: ipc,
  runtimeGroupClient: {},
  eventsClient: {},
  sessionsClient: {},
}));
vi.mock('../../../renderer/screens/sessions-spawn.js', () => ({ doSpawn: vi.fn() }));
vi.mock('../../../renderer/runtime/terminal-provider.js', () => ({ getTerminalManager: () => null }));

const MB = 1024 * 1024;
let rows: string[];
let pending: Array<(usage: SessionTempUsage | null) => void>;
let wrapper: VueWrapper;

const line = () => document.querySelector('.rb-temp')?.textContent;
const usage = (total: number, bin: number, deleting = 0): SessionTempUsage =>
  ({ totalBytes: total * MB, binBytes: bin * MB, deletingBytes: deleting * MB });

async function answer(value: SessionTempUsage | null): Promise<void> {
  pending.shift()!(value);
  await flushPromises();
}

async function open(): Promise<void> {
  wrapper = mount(RecycleBinModal, { props: { visible: true }, attachTo: document.body });
  await flushPromises();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.clearAllMocks();
  document.body.innerHTML = '';
  rows = ['one', 'two', 'three'];
  pending = [];
  useRecycleBin().entries.value = [];
  ipc.recycleBinList.mockImplementation(async () => rows.map(id => (
    { id, sessionId: id, name: id, cliType: 'c', workingDir: 'x:/p', cliSessionName: id, closedAt: Date.now() })));
  ipc.recycleBinForget.mockImplementation(async (id: string) => {
    rows = rows.filter(row => row !== id);
    return { ok: true };
  });
  ipc.recycleBinTempUsage.mockImplementation(() => new Promise(resolve => { pending.push(resolve); }));
});

afterEach(async () => {
  wrapper.unmount();
  while (pending.length > 0) await answer(null);
  vi.useRealTimers();
});

/** Opening lists the rows after the measurement began, so one more follows; settle both. */
async function openMeasured(value: SessionTempUsage): Promise<void> {
  await open();
  while (pending.length > 0) await answer(value);
  ipc.recycleBinTempUsage.mockClear();
}

describe('recycle bin window: temp folder size', () => {
  it('says it is measuring, then gives the total and the part of the bin', async () => {
    await open();
    expect(line()).toBe('Temp folders: measuring…');
    while (pending.length > 0) await answer(usage(1434, 820));
    expect(line()).toBe('Temp folders: 1.4 GB · 820 MB of it in the bin');
  });

  it('measures again after Forget, once for several, and not on a refresh or a timer', async () => {
    await openMeasured(usage(30, 20));
    await useRecycleBin().refresh();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(ipc.recycleBinTempUsage).not.toHaveBeenCalled();

    for (const id of ['one', 'two', 'three']) {
      await useRecycleBin().forget(id);
      await flushPromises();
    }
    expect(ipc.recycleBinTempUsage).toHaveBeenCalledTimes(1);
    expect(line()).toBe('Temp folders: 30.0 MB · 20.0 MB of it in the bin · measuring…');
    await answer(usage(30, 5));
    expect(ipc.recycleBinTempUsage).toHaveBeenCalledTimes(2);
    await answer(usage(10, 0));
    expect(line()).toBe('Temp folders: 10.0 MB · 0 B of it in the bin');
    expect(pending).toHaveLength(0);
  });

  it('looks again while Helm deletes, and stops when that no longer changes', async () => {
    await openMeasured(usage(30, 0, 20));
    expect(line()).toBe('Temp folders: 30.0 MB · 0 B of it in the bin · 20.0 MB being deleted');
    await vi.advanceTimersByTimeAsync(3_000);
    await answer(usage(15, 0, 5));
    await vi.advanceTimersByTimeAsync(3_000);
    await answer(usage(15, 0, 5));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(ipc.recycleBinTempUsage).toHaveBeenCalledTimes(2);
  });

  it('starts nothing more once the window is closed', async () => {
    await openMeasured(usage(30, 0, 20));
    await wrapper.setProps({ visible: false });
    await vi.advanceTimersByTimeAsync(600_000);
    rows = [];
    await useRecycleBin().refresh();
    await flushPromises();
    expect(ipc.recycleBinTempUsage).not.toHaveBeenCalled();
  });

  it('measures when reopened during an old measurement, without showing the old number', async () => {
    await open();
    await wrapper.setProps({ visible: false });
    await wrapper.setProps({ visible: true });
    await answer(usage(99, 99));
    expect(line()).toBe('Temp folders: measuring…');
    while (pending.length > 0) await answer(usage(10, 1));
    expect(line()).toBe('Temp folders: 10.0 MB · 1.0 MB of it in the bin');
  });

  it('says so when the size cannot be read', async () => {
    await open();
    while (pending.length > 0) await answer(null);
    expect(line()).toBe('Temp folders: size unknown');
  });
});

it('formatByteSize never shows 1024 of a unit', () => {
  expect([0, 1023, 1024, 99.94 * 1024, 100 * 1024, MB - 1, 5.5 * 1024 * MB].map(formatByteSize))
    .toEqual(['0 B', '1023 B', '1.0 KB', '99.9 KB', '100 KB', '1.0 MB', '5.5 GB']);
});
