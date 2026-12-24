/**
 * Session List PTY previews and message flights.
 *
 * Real SessionList, real useSessionPreviews over a real PtyOutputBuffer, and
 * real useMessageFlights. Only the flight IPC bridge is faked.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import SessionList from '../../../renderer/components/sidebar/SessionList.vue';
import { PtyOutputBuffer } from '../../../renderer/terminal/pty-output-buffer.js';
import { setTerminalManager } from '../../../renderer/runtime/terminal-provider.js';
import type { SessionMessageFlight } from '../../../src/session/message-flight.js';

const CardStub = {
  props: ['session', 'previewSource', 'previewPlaceholder', 'depth', 'messageLanded', 'unreadChatCount'],
  template: `<div class="card" :data-session-id="session.id" :data-depth="depth" :data-unread-chat-count="unreadChatCount" :class="{ landed: messageLanded }">
    <span v-if="previewSource" class="preview">{{ previewSource(session.id).join('|') }}</span>
    <span v-else-if="previewPlaceholder" class="placeholder">{{ previewPlaceholder }}</span>
  </div>`,
};
const GroupStub = {
  props: ['group'],
  template: '<div><div class="group-header" :data-dir-path="group.dirPath"></div><slot /></div>',
};

type FlightCallback = (flight: SessionMessageFlight) => void;
let flightCallback: FlightCallback | undefined;
let unsubscribed = 0;
let acked: string[] = [];
let buffer: PtyOutputBuffer;
let wrapper: VueWrapper | null = null;

// A mobile proxy id: the kind of id that would need CSS escaping in a selector.
const MOBILE_ID = 'mobile:dev/1"x';

function mountList(overrides: Record<string, unknown> = {}) {
  wrapper = mount(SessionList, {
    props: {
      hasSessions: true,
      groups: [
        { dirPath: 'X:\\repo', displayName: 'repo', collapsed: false, sessions: [
          { id: 'sA', name: 'A', cliType: 'claude' },
          { id: MOBILE_ID, name: 'B', cliType: 'claude' },
        ] },
        { dirPath: 'X:\\other "dir"', displayName: 'other', collapsed: true, sessions: [
          { id: 'sC', name: 'C', cliType: 'codex' },
        ] },
      ],
      directories: [],
      navIndexMap: new Map<string, number>(),
      activeFocus: 'sessions',
      focusedNavItem: null,
      focusColumn: 0,
      activeSessionId: 'sA',
      editingSessionId: null,
      sessionStates: new Map(),
      sessionActivityLevels: new Map(),
      artifactCounts: new Map(),
      workingPlanLabels: new Map(),
      workingPlanTooltips: new Map(),
      pendingSchedules: new Map(),
      gridSessions: new Set(),
      llmNotifications: new Map(),
      getCliDisplayName: (t: string) => t,
      resolveGroupDisplayName: (p: string) => p,
      sessionShortcutMap: new Map(),
      ...overrides,
    },
    global: { stubs: { SessionCard: CardStub, SessionGroup: GroupStub } },
    attachTo: document.body,
  });
  return wrapper;
}

function fly(flight: Partial<SessionMessageFlight>): void {
  flightCallback!({
    flightId: 'f1', senderSessionId: 'sA', senderSessionName: 'A',
    recipientSessionId: MOBILE_ID, recipientName: 'B', expectsResponse: false, isReply: false,
    ...flight,
  });
}

beforeEach(() => {
  flightCallback = undefined;
  unsubscribed = 0;
  acked = [];
  (window as any).helm = {
    sessions: {
      onSessionMessageFlight: (callback: FlightCallback) => {
        flightCallback = callback;
        return () => { flightCallback = undefined; unsubscribed++; };
      },
      ackSessionMessageFlight: async (flightId: string) => { acked.push(flightId); },
    },
  };
  buffer = new PtyOutputBuffer();
  setTerminalManager({ getOutputBuffer: () => buffer } as any);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  setTerminalManager(null);
  vi.useRealTimers();
  delete (window as any).helm;
});

describe('Session List PTY previews', () => {
  it('refreshes after new output, throttled rather than per chunk', async () => {
    vi.useFakeTimers();
    const list = mountList();
    buffer.append('sA', 'first\n');
    buffer.append('sA', 'second\n');
    await nextTick();
    expect(list.get('[data-session-id="sA"] .preview').text()).toBe('');

    vi.advanceTimersByTime(250);
    await nextTick();
    expect(list.get('[data-session-id="sA"] .preview').text()).toBe('first|second');
  });
});

describe('Session List preview width gate', () => {
  let observers: Array<(entries: Array<{ contentRect: { width: number } }>) => void> = [];
  let clientWidth = 0;

  beforeEach(() => {
    observers = [];
    clientWidth = 0;
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: (entries: Array<{ contentRect: { width: number } }>) => void) { observers.push(cb); }
      observe() {}
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => clientWidth);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('starts reading them as soon as the list is wide enough, and stops when it narrows again', async () => {
    buffer.append('sA', 'out\n');
    clientWidth = 300;
    const list = mountList();
    await nextTick();
    expect(list.find('.preview').exists()).toBe(false);

    observers.forEach(cb => cb([{ contentRect: { width: 420 } }]));
    await nextTick();
    expect(list.get('[data-session-id="sA"] .preview').text()).toBe('out');

    observers.forEach(cb => cb([{ contentRect: { width: 380 } }]));
    await nextTick();
    expect(list.find('.preview').exists()).toBe(false);
  });
});

describe('Session List message flights', () => {
  it('lands on the collapsed group header when the recipient row is hidden', async () => {
    const list = mountList();
    fly({ recipientSessionId: 'sC' });
    await nextTick();
    // Animated (not released at once) because the collapsed header is a target.
    expect(list.find('.message-flight').exists()).toBe(true);
    expect(acked).toEqual([]);
  });

  it('releases at once when the list is hidden (inactive dock tab), rows still mounted', async () => {
    const list = mountList();
    (list.get('.sessions-list').element as HTMLElement).checkVisibility = () => false;
    fly({});
    await nextTick();
    expect(list.find('.message-flight').exists()).toBe(false);
    expect(acked).toEqual(['f1']);
  });

  it('releases at once when the recipient is not in the list', async () => {
    const list = mountList();
    fly({ recipientSessionId: 'closed-session' });
    await nextTick();
    expect(list.find('.message-flight').exists()).toBe(false);
    expect(acked).toEqual(['f1']);
  });

  it('on unmount unsubscribes and releases flights still in the air', async () => {
    const list = mountList();
    fly({});
    await nextTick();

    list.unmount();
    wrapper = null;

    expect(unsubscribed).toBe(1);
    expect(acked).toEqual(['f1']);
  });
});
