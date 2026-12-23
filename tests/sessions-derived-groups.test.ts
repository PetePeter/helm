/**
 * Sidebar groups are a derivation, not a snapshot.
 *
 * `sessionsState.groups` / `.navList` used to be plain fields rebuilt by hand
 * from three separate call sites. Any session mutation that did not go through
 * a full refresh (a lock toggle, a grid move, an MCP/peer spawn) left the cards
 * rendering a stale copy of the session — the lock button could set `locked`
 * but never clear it, because it read the pre-toggle value forever.
 *
 * These tests pin the derivation: mutate the inputs, read the outputs, never
 * call a rebuild.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { nextTick } from 'vue';

import { state } from '../renderer/state.js';
import type { Session } from '../renderer/state.js';
import {
  sessionsState,
  setSessionCwdResolver,
} from '../renderer/stores/sessions-screen.js';
import { useRuntimeGroups } from '../renderer/composables/useRuntimeGroups.js';
import type { RuntimeGroup } from '../src/types/runtime-group.js';

const DIR_A = 'x:/work/alpha';
const DIR_B = 'x:/work/beta';

function makeSession(id: string, workingDir: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    name: id,
    cliType: 'claude',
    processId: 0,
    workingDir,
    ...extra,
  };
}

/** Every session the sidebar would render, flattened out of the groups. */
function renderedSessions(): Session[] {
  return sessionsState.groups.flatMap(group => group.sessions);
}

function setRuntimeGroups(groups: RuntimeGroup[]): void {
  useRuntimeGroups().groups.value = groups;
}

beforeEach(() => {
  state.sessions = [];
  state.activeSessionId = null;
  state.gridSessions.clear();
  sessionsState.groupPrefs = { order: [], collapsed: [], bookmarked: [] };
  sessionsState.sessionsFocusIndex = 0;
  setRuntimeGroups([]);
  setSessionCwdResolver(id => state.sessions.find(s => s.id === id)?.workingDir ?? '');
});

describe('derived sidebar groups', () => {
  // Regression: the count excluded the active session, so entering the only
  // hidden session read as "nothing hidden" and switched the toggle off.
  it('keeps Show hidden on while the only hidden session is active', async () => {
    state.sessions = [
      makeSession('shown', DIR_A),
      makeSession('hidden', DIR_B, { hidden: true }),
    ];
    sessionsState.showHiddenSessions = true;
    await nextTick();
    state.activeSessionId = 'hidden';
    await nextTick();
    state.activeSessionId = 'shown';
    await nextTick();
    expect(sessionsState.showHiddenSessions).toBe(true);
    expect(renderedSessions().map(session => session.id)).toContain('hidden');
    sessionsState.showHiddenSessions = false;
  });

  it('turns Show hidden off once no session is hidden', async () => {
    state.sessions = [makeSession('hidden', DIR_A, { hidden: true })];
    sessionsState.showHiddenSessions = true;
    await nextTick();
    state.sessions[0] = { ...state.sessions[0], hidden: false };
    await nextTick();
    expect(sessionsState.showHiddenSessions).toBe(false);
  });

  it('rebuilds when runtime groups change and keeps membership exclusive', () => {
    state.sessions = [makeSession('s1', DIR_A), makeSession('s2', DIR_A)];
    expect(sessionsState.groups.map(g => g.kind)).toEqual(['directory']);

    setRuntimeGroups([
      { id: 'rg1', name: 'Sprint', sessionIds: ['s1'], collapsed: false } as RuntimeGroup,
    ]);

    const [runtime, directory] = sessionsState.groups;
    expect(runtime.kind).toBe('runtime');
    expect(runtime.sessions.map(s => s.id)).toEqual(['s1']);
    // Exclusive: a runtime member must not also appear under its directory.
    expect(directory.sessions.map(s => s.id)).toEqual(['s2']);
  });
});

describe('nav list focus restore', () => {
  it('runs once per navList change, not per unrelated session field change', async () => {
    const { watchNavListRebuild } = await import('../renderer/composables/useAppBootstrap.js');
    const onRebuilt = vi.fn();
    const stop = watchNavListRebuild(onRebuilt);

    state.sessions = [makeSession('s1', DIR_A)];
    await nextTick();
    expect(onRebuilt).toHaveBeenCalledTimes(1);

    // A field the nav list does not depend on must not trigger focus restore.
    state.sessions[0] = { ...state.sessions[0], locked: true };
    await nextTick();
    expect(onRebuilt).toHaveBeenCalledTimes(1);

    state.sessions = [...state.sessions, makeSession('s2', DIR_B)];
    await nextTick();
    expect(onRebuilt).toHaveBeenCalledTimes(2);

    stop();
  });
});
