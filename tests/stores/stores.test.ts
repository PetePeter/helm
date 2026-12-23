/**
 * Pinia store tests — verify stores work with the reactive state singletons.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useAppStore } from '../../renderer/stores/app.js';
import { useLlmNotificationsStore } from '../../renderer/stores/llmNotifications.js';
import { state } from '../../renderer/state.js';
import { sessionsState } from '../../renderer/screens/sessions-state.js';

const memoryStorage = (() => {
  const backing = new Map<string, string>();
  return {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, value); },
    removeItem: (key: string) => { backing.delete(key); },
    clear: () => { backing.clear(); },
  };
})();

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage);
  localStorage.clear();
  setActivePinia(createPinia());

  // Reset state between tests
  state.sessions = [];
  state.activeSessionId = null;
  state.currentScreen = 'sessions';
  state.gamepadCount = 0;
  state.eventLog = [];
  state.cliTypes = [];
  state.availableSpawnTypes = [];
  state.cliBindingsCache = {};
  state.cliToolsCache = {};
  state.settingsTab = 'profiles';
  state.activeProfile = 'default';

  sessionsState.activeFocus = 'sessions';
  sessionsState.sessionsFocusIndex = 0;
});

// ---------------------------------------------------------------------------
// useAppStore
// ---------------------------------------------------------------------------

describe('useAppStore', () => {

  it('sessionCount excludes attached remote views', () => {
    const store = useAppStore();
    expect(store.sessionCount).toBe(0);
    state.sessions = [
      { id: 's1', name: 'A', cliType: 'test', processId: 1 },
      { id: 'r1', name: 'Remote', cliType: 'test', processId: 2, remote: { peerId: 'peer', sessionId: 'remote' } },
    ];
    expect(store.sessionCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// useSessionsScreenStore
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// useConfigStore
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// usePlansStore
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// useLlmNotificationsStore
// ---------------------------------------------------------------------------

describe('useLlmNotificationsStore', () => {

  it('prepends newer notifications instead of overwriting older ones', () => {
    const store = useLlmNotificationsStore();
    store.add({ sessionId: 's1', title: 'T1', content: 'C1' });
    store.add({ sessionId: 's1', title: 'T2', content: 'C2' });
    const notifications = store.bySession.get('s1') ?? [];
    expect(notifications).toHaveLength(2);
    expect(notifications[0]?.title).toBe('T2');
    expect(notifications[1]?.title).toBe('T1');
  });
});

describe('useLlmNotificationsStore — user notes', () => {
  it('keeps a user note (and its kind) across a reload', () => {
    useLlmNotificationsStore().add({ sessionId: 's1', title: 'Note', content: 'check copilot', kind: 'note' });
    setActivePinia(createPinia());
    const [note] = useLlmNotificationsStore().bySession.get('s1') ?? [];
    expect(note).toMatchObject({ content: 'check copilot', kind: 'note' });
  });
});
