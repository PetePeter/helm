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
import { FLIGHT_LANDING_FLASH_MS } from '../../../renderer/composables/useMessageFlights.js';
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
  it('shows the last 3 non-blank lines of each session by default', () => {
    buffer.append('sA', 'l1\nl2\n\n   \nl3\nl4\nl5\nl6\n');
    const list = mountList();
    const preview = list.get('[data-session-id="sA"] .preview');
    expect(preview.text()).toBe('l4|l5|l6');
  });

  it.each([1, 2, 5, 8])('serves the configured %i lines', (count) => {
    buffer.append('sA', Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join('\n') + '\n');
    const list = mountList({ previewLines: count });
    const shown = list.get('[data-session-id="sA"] .preview').text().split('|');
    expect(shown).toHaveLength(count);
    expect(shown.at(-1)).toBe('l12');
  });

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

  it('attaches to a terminal manager created after the list mounted', async () => {
    setTerminalManager(null);
    const list = mountList();
    const late = new PtyOutputBuffer();
    late.append('sA', 'late\n');
    setTerminalManager({ getOutputBuffer: () => late } as any);
    await nextTick();
    expect(list.get('[data-session-id="sA"] .preview').text()).toBe('late');
  });

  it('renders no preview, and no placeholder, when previews are Off', () => {
    buffer.append('sA', 'x\n');
    const list = mountList({ previewLines: 0 });
    expect(list.find('.preview').exists()).toBe(false);
    expect(list.find('.placeholder').exists()).toBe(false);
  });

  it('previews every visible row, not only the selected one', () => {
    const list = mountList();
    // sC sits in a collapsed group, so it has no row.
    expect(list.findAll('.preview')).toHaveLength(2);
    expect(list.find('[data-session-id="sA"] .preview').exists()).toBe(true);
    const mobileRow = list.findAll('.card').find(card => card.attributes('data-session-id') === MOBILE_ID)!;
    expect(mobileRow.find('.preview').exists()).toBe(true);
  });

  it("keeps a peer's unattached row in the preview column with a placeholder, and previews attached ones", () => {
    buffer.append('sA', 'attached output\n');
    const list = mountList({
      source: 'peer',
      groups: [{ dirPath: 'peer:p1', displayName: 'Peer', kind: 'peer', collapsed: false, sessions: [
        { id: 'sA', name: 'A', cliType: 'claude', peerAttached: true },
        { id: 'sB', name: 'B', cliType: 'claude', peerAttached: false },
      ] }],
    });
    expect(list.get('[data-session-id="sA"] .preview').text()).toBe('attached output');
    expect(list.find('[data-session-id="sB"] .preview').exists()).toBe(false);
    expect(list.get('[data-session-id="sB"] .placeholder').text()).toBe('Attach to preview');
  });

  it('passes a row\'s depth to its card, defaulting to 0', () => {
    const list = mountList({
      groups: [{ dirPath: 'X:\\repo', displayName: 'repo', collapsed: false, sessions: [
        { id: 'sA', name: 'A', cliType: 'claude' },
        { id: 'sB', name: 'B', cliType: 'claude', depth: 2 },
      ] }],
    });
    expect(list.get('[data-session-id="sA"]').attributes('data-depth')).toBe('0');
    expect(list.get('[data-session-id="sB"]').attributes('data-depth')).toBe('2');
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

  it('reads no previews while the list is narrower than the preview breakpoint', async () => {
    buffer.append('sA', 'out\n');
    clientWidth = 419;
    const list = mountList();
    await nextTick();
    expect(list.find('.preview').exists()).toBe(false);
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

  it('follows the user\'s width setting, live', async () => {
    buffer.append('sA', 'out\n');
    clientWidth = 500;
    const list = mountList({ previewMinWidth: 640 });
    await nextTick();
    expect(list.find('.preview').exists()).toBe(false);

    await list.setProps({ previewMinWidth: 480 });
    expect(list.get('[data-session-id="sA"] .preview').text()).toBe('out');
  });

  it('shows no placeholder either while narrow: the cell is not there at all', () => {
    clientWidth = 300;
    const list = mountList({
      source: 'peer',
      groups: [{ dirPath: 'peer:p1', displayName: 'Peer', kind: 'peer', collapsed: false, sessions: [
        { id: 'sB', name: 'B', cliType: 'claude', peerAttached: false },
      ] }],
    });
    expect(list.find('.placeholder').exists()).toBe(false);
  });
});

describe('Session List Chat unread counts', () => {
  it('passes local per-session counts to cards and suppresses them for peer rows', () => {
    const local = mountList({ unreadChatCountFor: (sessionId: string) => sessionId === 'sA' ? 3 : 0 });
    expect(local.get('[data-session-id="sA"]').attributes('data-unread-chat-count')).toBe('3');
    local.unmount();
    wrapper = null;

    const peers = mountList({ source: 'peer', unreadChatCountFor: () => 7 });
    expect(peers.get('[data-session-id="sA"]').attributes('data-unread-chat-count')).toBe('0');
  });
});

describe('Session List message flights', () => {
  it('flies to the recipient row and acks only when the envelope lands', async () => {
    const list = mountList();
    fly({});
    await nextTick();

    const flight = list.get('.message-flight');
    expect(acked).toEqual([]);
    await flight.trigger('animationend');

    expect(list.find('.message-flight').exists()).toBe(false);
    expect(acked).toEqual(['f1']);
  });

  it('flashes the recipient row after landing, then clears the flash', async () => {
    vi.useFakeTimers();
    const list = mountList();
    fly({});
    await nextTick();
    await list.get('.message-flight').trigger('animationend');

    const recipient = list.findAll('.card').find(c => c.attributes('data-session-id') === MOBILE_ID)!;
    expect(recipient.classes()).toContain('landed');
    vi.advanceTimersByTime(FLIGHT_LANDING_FLASH_MS);
    await nextTick();
    expect(recipient.classes()).not.toContain('landed');
  });

  it('colours replies differently from first sends', async () => {
    const list = mountList();
    fly({ flightId: 'send' });
    fly({ flightId: 'reply', isReply: true });
    await nextTick();
    const styles = list.findAll('.message-flight').map(f => f.attributes('style'));
    expect(styles[0]).toContain('#4488ff');
    expect(styles[1]).toContain('#ff9f1a');
  });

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

  it('flies in from the top-right corner for a sender with no row', async () => {
    const list = mountList();
    fly({ senderSessionId: 'mobile:phone', recipientSessionId: 'sA' });
    await nextTick();
    expect(list.find('.message-flight').exists()).toBe(true);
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
