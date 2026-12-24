/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount } from '@vue/test-utils';
import { useNow } from '../../renderer/composables/useNow.js';

const Reader = defineComponent({
  setup() {
    const now = useNow();
    return () => h('span', String(now.value));
  },
});

describe('useNow', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it('runs one interval for any number of readers and clears it with the last unmount', () => {
    const set = vi.spyOn(globalThis, 'setInterval');
    const clear = vi.spyOn(globalThis, 'clearInterval');
    const readers = [mount(Reader), mount(Reader), mount(Reader)];
    expect(set).toHaveBeenCalledTimes(1);

    readers[0].unmount();
    readers[1].unmount();
    expect(clear).not.toHaveBeenCalled();
    readers[2].unmount();
    expect(clear).toHaveBeenCalledTimes(1);

    const again = mount(Reader); // a later reader starts a fresh interval
    expect(set).toHaveBeenCalledTimes(2);
    again.unmount();
    expect(clear).toHaveBeenCalledTimes(2);
  });
});
