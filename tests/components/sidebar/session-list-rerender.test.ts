/**
 * Render discipline of the Session List, counted with real components.
 *
 * The app replaces ONE state.sessions row per session:updated batch and bumps a
 * 1 Hz clock tick. Neither may re-render the rows that did not change: with
 * dozens of sessions, a list that re-rendered every card each second and on
 * every 50 ms batch was most of the renderer's idle cost.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { computed, defineComponent, h, nextTick, reactive, ref } from 'vue';
import SessionList from '../../../renderer/components/sidebar/SessionList.vue';
import { state } from '../../../renderer/state.js';

type Row = { id: string; name: string; cliType: string; title?: string; lastPromptAt?: number };

/** Instances re-rendered since the last reset, by component name and session id. */
const updated = new Map<string, number>();
const countedMixin = {
  updated(this: { $options: { __name?: string }; $props: { session?: { id: string }; since?: number } }) {
    const name = this.$options.__name;
    if (name === 'SessionCard') bump(`card:${this.$props.session!.id}`);
    else if (name === 'SessionList') bump('list');
    else if (name === 'ElapsedClock') bump('clock');
  },
};
function bump(key: string): void { updated.set(key, (updated.get(key) ?? 0) + 1); }
const updatedKeys = () => [...updated.keys()].sort();

const NOW = 1_700_000_000_000;
let sessions: Row[];
let focusColumn: ReturnType<typeof ref<number>>;
let focusedId: ReturnType<typeof ref<string>>;
let wrapper: VueWrapper | null = null;

function mountList() {
  // Like the app: groups derive from the reactive session array, and the
  // session objects inside them are the array's own (reactive) elements.
  const groups = computed(() => [
    { dirPath: '/repo', displayName: 'repo', collapsed: false, sessions: sessions.slice() },
  ]);
  const Host = defineComponent({
    setup() {
      return () => h(SessionList as never, {
        hasSessions: true,
        groups: groups.value,
        directories: [],
        navIndexMap: new Map(sessions.map((s, i) => [s.id, i + 1])),
        activeFocus: 'sessions',
        focusedNavItem: { id: focusedId.value, type: 'session-card' },
        focusColumn: focusColumn.value,
        activeSessionId: null,
        editingSessionId: null,
        sessionStates: new Map(),
        sessionActivityLevels: new Map(),
        artifactCounts: new Map(),
        workingPlanLabels: new Map(),
        workingPlanTooltips: new Map(),
        pendingSchedules: new Map(),
        snappedOutSessions: new Set(),
        llmNotifications: new Map(),
        getCliDisplayName: (c: string) => c,
        resolveGroupDisplayName: (p: string) => p,
        sessionShortcutMap: new Map(),
      });
    },
  });
  wrapper = mount(Host, { global: { mixins: [countedMixin] } });
  return wrapper;
}

beforeEach(() => {
  updated.clear();
  focusColumn = ref(0);
  focusedId = ref('s1');
  sessions = reactive<Row[]>([
    { id: 's1', name: 'one', cliType: 'claude-code', title: 'a', lastPromptAt: NOW - 60_000 },
    { id: 's2', name: 'two', cliType: 'claude-code', title: 'b', lastPromptAt: NOW - 60_000 },
    { id: 's3', name: 'three', cliType: 'claude-code', title: 'c', lastPromptAt: NOW - 60_000 },
    { id: 's4', name: 'four', cliType: 'claude-code', title: 'd', lastPromptAt: NOW - 60_000 },
  ]);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.useRealTimers();
});

describe('Session List render discipline', () => {
  it('an update to one session re-renders only that session\'s card', async () => {
    mountList();
    updated.clear();

    // What useAppBootstrap's batcher does: replace the one row.
    sessions[1] = { ...sessions[1]!, title: 'changed' };
    await nextTick();

    expect(updatedKeys()).toEqual(['card:s2', 'list']);
  });

  it('keeps rendering that one card correctly', async () => {
    const list = mountList();
    sessions[1] = { ...sessions[1]!, title: 'changed' };
    await nextTick();
    expect(list.get('[data-session-id="s2"] .session-meta').text()).toBe('changed');
    expect(list.get('[data-session-id="s3"] .session-meta').text()).toBe('c');
  });

  it('the 1 Hz clock tick re-renders the clock spans only, not the list or any card', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const list = mountList();
    expect(list.get('[data-session-id="s1"] .session-timer').text()).toBe('0:00:01:00');
    updated.clear();

    vi.setSystemTime(NOW + 1_000);
    state.lastOutputTimes.set('__tick__', Date.now());
    await nextTick();

    expect(list.get('[data-session-id="s1"] .session-timer').text()).toBe('0:00:01:01');
    expect(updated.get('clock')).toBe(4);
    expect(updatedKeys()).toEqual(['clock']);
  });

  it('moving the gamepad column re-renders only the focused card', async () => {
    mountList();
    updated.clear();

    focusColumn.value = 2;
    await nextTick();

    expect(updatedKeys()).toEqual(['card:s1', 'list']);
  });
});
