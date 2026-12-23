/**
 * Gamepad D-pad & Stick Key Repeat Engine Tests
 *
 * Verifies that held D-pad/stick buttons fire repeated callbacks
 * with configurable delays and rates.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Helpers: build a mock Gamepad object
// ---------------------------------------------------------------------------

function makeButton(pressed: boolean, value = pressed ? 1 : 0): GamepadButton {
  return { pressed, touched: pressed, value };
}

function makeGamepad(
  overrides: {
    index?: number;
    buttons?: Partial<Record<number, { pressed: boolean; value?: number }>>;
    axes?: number[];
    mapping?: GamepadMappingType;
    numButtons?: number;
  } = {},
): Gamepad {
  const idx = overrides.index ?? 0;
  const numBtns = overrides.numButtons ?? 16;
  const buttonsRaw = new Array(numBtns).fill(null).map(() => makeButton(false));
  if (overrides.buttons) {
    for (const [i, b] of Object.entries(overrides.buttons)) {
      buttonsRaw[Number(i)] = makeButton(b!.pressed, b!.value ?? (b!.pressed ? 1 : 0));
    }
  }
  const axes = overrides.axes ?? [0, 0, 0, 0];

  return {
    id: 'Mock Gamepad',
    index: idx,
    connected: true,
    mapping: overrides.mapping ?? 'standard',
    buttons: buttonsRaw,
    axes,
    hapticActuators: [],
    vibrationActuator: null as any,
    timestamp: performance.now(),
  } as unknown as Gamepad;
}

// ---------------------------------------------------------------------------
// Global stubs — must be set BEFORE importing the module under test
// ---------------------------------------------------------------------------

const mockGamepads: (Gamepad | null)[] = [null, null, null, null];

vi.stubGlobal('navigator', {
  getGamepads: () => mockGamepads,
});

// Capture window.addEventListener registrations but delegate timer stubs to vitest
const windowEventListeners: Record<string, Function[]> = {};
const realWindow = globalThis.window ?? {};
vi.stubGlobal('window', {
  ...realWindow,
  addEventListener: (event: string, handler: Function) => {
    if (!windowEventListeners[event]) windowEventListeners[event] = [];
    windowEventListeners[event].push(handler);
  },
  setInterval: (...args: Parameters<typeof setInterval>) => setInterval(...args),
  clearInterval: (...args: Parameters<typeof clearInterval>) => clearInterval(...args),
});

// Must import AFTER stubs are in place
import { BrowserGamepadPoller } from '../renderer/gamepad.js';

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('Gamepad Repeat Engine', () => {
  let poller: BrowserGamepadPoller;
  let events: Array<{ button: string; gamepadIndex: number }>;
  let unsubscribe: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    poller = new BrowserGamepadPoller();
    events = [];
    unsubscribe = poller.onButton((e) => {
      events.push({ button: e.button, gamepadIndex: e.gamepadIndex });
    });
    // Clear the mock gamepad slots
    mockGamepads.fill(null);
  });

  afterEach(() => {
    unsubscribe();
    poller.stop();
    vi.useRealTimers();
  });

  // Helper: set the mock gamepad and advance one poll tick (16ms)
  function setGamepad(gp: Gamepad | null, index = 0): void {
    mockGamepads[index] = gp;
  }

  function tick(ms = 16): void {
    vi.advanceTimersByTime(ms);
  }

  function startAndTick(ms = 16): void {
    poller.start();
    tick(ms);
  }

  // =========================================================================
  // 1. D-pad repeat fires after initial delay
  // =========================================================================
  describe('D-pad repeat', () => {
    // =========================================================================
    // 3. D-pad repeat fires at repeatRate after initial delay
    // =========================================================================
    it('fires at repeatRate after initial delay', () => {
      const gp = makeGamepad({ buttons: { 12: { pressed: true } } });
      setGamepad(gp);

      startAndTick(); // initial press at t=16
      expect(events.filter(e => e.button === 'DPadUp').length).toBe(1);

      // Advance to just past initial delay (400ms)
      tick(400);
      const afterInitial = events.filter(e => e.button === 'DPadUp').length;
      expect(afterInitial).toBeGreaterThan(1);

      // Advance another repeatRate period (120ms + poll alignment margin)
      const countBefore = events.filter(e => e.button === 'DPadUp').length;
      tick(144); // 9 poll ticks (144ms) > 120ms repeatRate
      const countAfter = events.filter(e => e.button === 'DPadUp').length;
      expect(countAfter).toBeGreaterThan(countBefore);
    });
  });

  // =========================================================================
  // 4. Stick repeat rate scales with displacement
  // =========================================================================
  describe('Stick repeat', () => {
    // =========================================================================
    // 5. Stick below deadzone does not repeat
    // =========================================================================
    it('does not repeat below deadzone', () => {
      // 0.1 deflection — below default 0.25 deadzone
      const gp = makeGamepad({ axes: [0, 0.1, 0, 0] });
      setGamepad(gp);

      startAndTick(); // no edge detect should fire (below threshold)
      expect(events.filter(e => e.button === 'LeftStickDown').length).toBe(0);

      // Advance well past any delay
      tick(1000);
      expect(events.filter(e => e.button === 'LeftStickDown').length).toBe(0);
    });
  });

  // =========================================================================
  // 6. Release stops repeat
  // =========================================================================
  it('release stops repeat', () => {
    const gpPressed = makeGamepad({ buttons: { 12: { pressed: true } } });
    const gpReleased = makeGamepad({ buttons: { 12: { pressed: false } } });

    setGamepad(gpPressed);
    startAndTick(); // initial press
    expect(events.filter(e => e.button === 'DPadUp').length).toBe(1);

    // Release the button before initial delay expires
    setGamepad(gpReleased);
    tick(16); // release edge detected

    // Advance well past initial delay
    tick(1000);
    // Should only have the initial press (no repeats after release)
    expect(events.filter(e => e.button === 'DPadUp').length).toBe(1);
  });

  // =========================================================================
  // 8. Multiple simultaneous directions
  // =========================================================================
  it('multiple D-pad directions repeat independently', () => {
    // Hold DPadUp (12) and DPadRight (15) simultaneously
    const gp = makeGamepad({
      buttons: {
        12: { pressed: true },
        15: { pressed: true },
      },
    });
    setGamepad(gp);

    startAndTick(); // initial press for both
    expect(events.filter(e => e.button === 'DPadUp').length).toBe(1);
    expect(events.filter(e => e.button === 'DPadRight').length).toBe(1);

    // Advance past initial delay
    tick(416); // past 400ms initial delay
    const upCount = events.filter(e => e.button === 'DPadUp').length;
    const rightCount = events.filter(e => e.button === 'DPadRight').length;
    expect(upCount).toBeGreaterThan(1);
    expect(rightCount).toBeGreaterThan(1);
  });

  // =========================================================================
  // 10. Repeat events bypass debounce
  // =========================================================================
  it('repeat events bypass debounce', () => {
    // Use fast config so repeats happen quickly
    poller.setRepeatConfig({
      dpad: { initialDelay: 50, repeatRate: 30 },
      sticks: {
        left: { deadzone: 0.25, repeatRate: 100 },
        right: { deadzone: 0.25, repeatRate: 150 },
      },
    });

    const gp = makeGamepad({ buttons: { 12: { pressed: true } } });
    setGamepad(gp);

    startAndTick(); // initial press
    expect(events.filter(e => e.button === 'DPadUp').length).toBe(1);

    // Repeats should fire even within the 250ms debounce window
    // At t=16 + 50 + 30 = 96ms, well within 250ms debounce
    tick(100);
    const repeatCount = events.filter(e => e.button === 'DPadUp').length;
    expect(repeatCount).toBeGreaterThan(1);
  });

  // =========================================================================
  // 11. Non-repeatable buttons do not repeat
  // =========================================================================
  it('non-repeatable buttons do not repeat', () => {
    // Button A (index 0) is not repeatable
    const gp = makeGamepad({ buttons: { 0: { pressed: true } } });
    setGamepad(gp);

    startAndTick(); // initial press
    expect(events.filter(e => e.button === 'A').length).toBe(1);

    // Advance well past any delay
    tick(1000);
    // Should still be just the initial press
    expect(events.filter(e => e.button === 'A').length).toBe(1);
  });

  // =========================================================================
  // 12. Quadratic acceleration curve
  // =========================================================================
  describe('Quadratic acceleration', () => {
    it('respects 40ms minimum interval cap', () => {
      // Set repeatRate to 20 (below 40ms minimum)
      poller.setRepeatConfig({
        dpad: { initialDelay: 400, repeatRate: 120 },
        sticks: {
          left: { deadzone: 0.25, repeatRate: 20 },
          right: { deadzone: 0.25, repeatRate: 20 },
        },
      });

      const gp = makeGamepad({ axes: [0, 1.0, 0, 0] }); // full deflection
      setGamepad(gp);
      startAndTick();
      events.length = 0;

      // At full deflection with quadratic, interval = slowRate - 1*1*(300-40) = 40ms
      // In 320ms we expect ~8 repeats (320/40)
      tick(320);
      const count = events.filter(e => e.button === 'LeftStickDown').length;
      // With 40ms floor and 16ms poll tick, expect at least 4 repeats in 320ms
      expect(count).toBeGreaterThanOrEqual(4);
      // But not more than 20 (which would indicate no floor)
      expect(count).toBeLessThanOrEqual(20);
    });
  });
});

// =============================================================================
// Generic Gamepad D-Pad (axes-based detection)
// =============================================================================

describe('Generic Gamepad D-Pad (axes-based)', () => {
  let poller: BrowserGamepadPoller;
  let events: Array<{ button: string; gamepadIndex: number }>;
  let releases: Array<{ button: string }>;
  let unsubscribe: () => void;
  let unsubRelease: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    poller = new BrowserGamepadPoller();
    events = [];
    releases = [];
    unsubscribe = poller.onButton((e) => {
      events.push({ button: e.button, gamepadIndex: e.gamepadIndex });
    });
    unsubRelease = poller.onRelease((e) => {
      releases.push({ button: e.button });
    });
    mockGamepads.fill(null);
  });

  afterEach(() => {
    unsubscribe();
    unsubRelease();
    poller.stop();
    vi.useRealTimers();
  });

  function setGamepad(gp: Gamepad | null, index = 0): void {
    mockGamepads[index] = gp;
  }

  function tick(ms = 16): void {
    vi.advanceTimersByTime(ms);
  }

  function startAndTick(ms = 16): void {
    poller.start();
    tick(ms);
  }

  // -------------------------------------------------------------------------
  // Standard mapping unchanged
  // -------------------------------------------------------------------------
  it('standard mapping still uses buttons 12-15', () => {
    const gp = makeGamepad({
      mapping: 'standard',
      buttons: { 12: { pressed: true } },
    });
    setGamepad(gp);
    startAndTick();
    expect(events.filter(e => e.button === 'DPadUp').length).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Dual-axis D-pad (axes 6/7)
  // -------------------------------------------------------------------------
  describe('Dual-axis D-pad (axes 6/7)', () => {
    it('detects diagonal (up+left)', () => {
      const gp = makeGamepad({
        mapping: '' as GamepadMappingType,
        axes: [0, 0, 0, 0, 0, 0, -1, -1],
        numButtons: 12,
      });
      setGamepad(gp);
      startAndTick();
      expect(events.filter(e => e.button === 'DPadUp').length).toBe(1);
      expect(events.filter(e => e.button === 'DPadLeft').length).toBe(1);
    });

    it('fires release when returning to center', () => {
      const gpPressed = makeGamepad({
        mapping: '' as GamepadMappingType,
        axes: [0, 0, 0, 0, 0, 0, 0, -1],
        numButtons: 12,
      });
      const gpReleased = makeGamepad({
        mapping: '' as GamepadMappingType,
        axes: [0, 0, 0, 0, 0, 0, 0, 0],
        numButtons: 12,
      });

      setGamepad(gpPressed);
      startAndTick();
      expect(events.filter(e => e.button === 'DPadUp').length).toBe(1);

      setGamepad(gpReleased);
      tick();
      expect(releases.filter(e => e.button === 'DPadUp').length).toBe(1);
    });
  });

  // -------------------------------------------------------------------------
  // Hat switch axis (axis 9)
  // -------------------------------------------------------------------------
  describe('Hat switch axis', () => {
    // 10 axes: 0-3 sticks, 4-7 other, 8 unknown, 9 hat
    // Dual-axis on (6,7) would be checked first but they're 0,
    // so hat on axis 9 is the fallback

    it('detects NE (diagonal) at ~-0.714', () => {
      const gp = makeGamepad({
        mapping: '' as GamepadMappingType,
        axes: [0, 0, 0, 0, 0, 0, 0, 0, 0, -0.714],
        numButtons: 12,
      });
      setGamepad(gp);
      startAndTick();
      expect(events.filter(e => e.button === 'DPadUp').length).toBe(1);
      expect(events.filter(e => e.button === 'DPadRight').length).toBe(1);
    });

    it('fires release when hat returns to neutral', () => {
      const gpPressed = makeGamepad({
        mapping: '' as GamepadMappingType,
        axes: [0, 0, 0, 0, 0, 0, 0, 0, 0, -1.0],
        numButtons: 12,
      });
      const gpNeutral = makeGamepad({
        mapping: '' as GamepadMappingType,
        axes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 1.286],
        numButtons: 12,
      });

      setGamepad(gpPressed);
      startAndTick();
      expect(events.filter(e => e.button === 'DPadUp').length).toBe(1);

      setGamepad(gpNeutral);
      tick();
      expect(releases.filter(e => e.button === 'DPadUp').length).toBe(1);
    });

    it('value 0.0 does NOT trigger (outside tolerance of known directions)', () => {
      const gp = makeGamepad({
        mapping: '' as GamepadMappingType,
        axes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0.0],
        numButtons: 12,
      });
      setGamepad(gp);
      startAndTick();
      expect(events.filter(e => e.button.startsWith('DPad')).length).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // Dual-axis takes priority over hat when both present
  // -------------------------------------------------------------------------
  it('dual-axis takes priority when axes 6/7 have values', () => {
    const gp = makeGamepad({
      mapping: '' as GamepadMappingType,
      axes: [0, 0, 0, 0, 0, 0, 1, 0, 0, -1.0], // axis 6=right, axis 9=hat N
      numButtons: 12,
    });
    setGamepad(gp);
    startAndTick();
    // Dual-axis detected right; hat should NOT also fire up
    expect(events.filter(e => e.button === 'DPadRight').length).toBe(1);
    expect(events.filter(e => e.button === 'DPadUp').length).toBe(0);
  });

  // -------------------------------------------------------------------------
  // D-pad repeat works for generic gamepads too
  // -------------------------------------------------------------------------
  it('axes-based D-pad repeats like button D-pad', () => {
    const gp = makeGamepad({
      mapping: '' as GamepadMappingType,
      axes: [0, 0, 0, 0, 0, 0, 0, -1],
      numButtons: 12,
    });
    setGamepad(gp);
    startAndTick();
    expect(events.filter(e => e.button === 'DPadUp').length).toBe(1);

    // Past initial delay (400ms) repeats should fire
    tick(416);
    expect(events.filter(e => e.button === 'DPadUp').length).toBeGreaterThan(1);
  });
});

// =============================================================================
// Static helpers (unit tests)
// =============================================================================

