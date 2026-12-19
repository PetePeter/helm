/**
 * Per-session chat/terminal memory. Regression: Chat and Terminal share one
 * dock tab group, so the view "flipped" between sessions and after restarts.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nextTick, ref } from 'vue';
import { loadSessions, saveSessions } from '../src/session/session-persistence';
import type { SessionInfo, SessionView } from '../src/types/session';
import { useSessionViewMemory } from '../renderer/composables/useSessionViewMemory';

describe('preferredView persistence', () => {
  let dir: string;
  let file: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'helm-pref-view-')); file = join(dir, 'sessions.yaml'); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const session = (overrides: Partial<SessionInfo> = {}): SessionInfo =>
    ({ id: 's1', name: 'work', cliType: 'claudecode', processId: 1, ...overrides });

  it('survives a save/load round trip', () => {
    saveSessions([session({ preferredView: 'chat' }), session({ id: 's2', preferredView: 'terminal' })], file);
    expect(loadSessions(file).map((s) => s.preferredView)).toEqual(['chat', 'terminal']);
  });

  it('drops an unknown value on load', () => {
    writeFileSync(file, 'sessions:\n  - id: s1\n    name: work\n    cliType: claudecode\n    processId: 1\n    preferredView: grid\n');
    const [restored] = loadSessions(file);
    expect(restored).toBeDefined();
    expect(restored.preferredView).toBeUndefined();
  });
});

describe('useSessionViewMemory', () => {
  function setup(saved: Record<string, SessionView | undefined>) {
    const active = ref<string | null>(null);
    const view = ref<SessionView | null>('terminal');
    const saves: Array<[string, SessionView]> = [];
    useSessionViewMemory({
      activeSessionId: () => active.value,
      currentView: () => view.value,
      preferredView: (id) => saved[id],
      show: (next) => { view.value = next; },
      save: (id, next) => { saved[id] = next; saves.push([id, next]); },
    });
    return { active, view, saves };
  }

  it('brings each session\'s own view forward when it is selected', async () => {
    const { active, view } = setup({ a: 'chat', b: 'terminal' });
    active.value = 'a'; await nextTick();
    expect(view.value).toBe('chat');
    active.value = 'b'; await nextTick();
    expect(view.value).toBe('terminal');
    active.value = 'a'; await nextTick();
    expect(view.value).toBe('chat');
  });

  it('saves a tab switch for the active session only', async () => {
    const { active, view, saves } = setup({});
    active.value = 'a'; await nextTick();
    view.value = 'chat'; await nextTick();
    expect(saves).toEqual([['a', 'chat']]);
    active.value = 'b'; await nextTick();
    expect(view.value).toBe('chat'); // no saved view: b keeps whatever shows
    expect(saves).toEqual([['a', 'chat']]);
  });

  it('does not save while no session is active or neither pane shows', async () => {
    const { view, saves, active } = setup({});
    view.value = 'chat'; await nextTick();
    active.value = 'a'; await nextTick();
    view.value = null; await nextTick();
    expect(saves).toEqual([]);
  });
});
