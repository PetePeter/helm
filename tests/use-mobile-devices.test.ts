/**
 * useMobileDevices — the reactive contract the Mobile tab and its dialog rely on.
 *
 * The behaviours worth guarding are the ones that leave the UI lying: a
 * successful pairing must dismiss its own dialog (the peers equivalent once left
 * the six digits on screen forever), a refused start must surface the reason
 * rather than spinning, and a dialog opened mid-flow must adopt the real state.
 *
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/** Captured event handlers, so a test can fire a real main-process event. */
const handlers: Record<string, (payload: any) => void> = {};
const on = (name: string) => (cb: (payload: any) => void) => { handlers[name] = cb; };

let devicesFromMain: any[] = [];
let startResult: { ok: boolean; reason?: string } = { ok: true };
let stateFromMain: any = { status: 'idle' };
let apkResult: any = {
  ok: true,
  version: '2.7.3',
  tag: 'v2.7.3',
  assetName: 'helm-2.7.3.apk',
  url: 'https://github.com/PetePeter/helm/releases/download/v2.7.3/helm-2.7.3.apk',
  qrPayload: 'https://github.com/PetePeter/helm/releases/download/v2.7.3/helm-2.7.3.apk',
  availability: 'available',
  note: '',
};
const calls: Array<[string, ...any[]]> = [];
let lanFromMain = { enabled: false, port: 47475, listening: false, addresses: [] as string[] };

vi.mock('../renderer/ipc/clients.js', () => ({
  mobileClient: {
    mobileList: async () => devicesFromMain,
    mobileStartPairing: async () => { calls.push(['start']); return startResult; },
    mobileConfirmPairing: async (accepted: boolean) => { calls.push(['confirm', accepted]); return { ok: true }; },
    mobileCancelPairing: async () => { calls.push(['cancel']); return { ok: true }; },
    mobilePairingState: async () => stateFromMain,
    mobileSetAllowList: async (id: string, allow: string[]) => { calls.push(['allow', id, allow]); return { ok: true }; },
    mobileSetEnabled: async (id: string, on2: boolean) => { calls.push(['enabled', id, on2]); return { ok: true }; },
    mobileRevoke: async (id: string) => { calls.push(['revoke', id]); return { ok: true }; },
    mobileApkRelease: async () => { calls.push(['apk']); return apkResult; },
    mobileLanConfig: async () => lanFromMain,
    mobileSetLanConfig: async (config: { enabled: boolean; port: number }) => {
      calls.push(['lan', config.enabled, config.port]);
      return { ok: true };
    },
  },
  eventsClient: {
    onMobileDevicesChanged: on('devices'),
    onMobilePairingState: on('state'),
  },
}));

const { useMobileDevices, resetMobileDevicesStateForTesting } =
  await import('../renderer/composables/useMobileDevices.js');

describe('useMobileDevices', () => {
  beforeEach(() => {
    resetMobileDevicesStateForTesting();
    devicesFromMain = [];
    startResult = { ok: true };
    stateFromMain = { status: 'idle' };
    apkResult = {
      ok: true,
      version: '2.7.3',
      tag: 'v2.7.3',
      assetName: 'helm-2.7.3.apk',
      url: 'https://github.com/PetePeter/helm/releases/download/v2.7.3/helm-2.7.3.apk',
      qrPayload: 'https://github.com/PetePeter/helm/releases/download/v2.7.3/helm-2.7.3.apk',
      availability: 'available',
      note: '',
    };
    lanFromMain = { enabled: false, port: 47475, listening: false, addresses: [] };
    calls.length = 0;
    for (const key of Object.keys(handlers)) delete handlers[key];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not cancel a pairing that already succeeded when the dialog closes', async () => {
    const mobile = useMobileDevices();
    mobile.ensureSubscribed();
    await vi.runAllTimersAsync();
    void mobile.startPairing();
    await vi.advanceTimersByTimeAsync(0);
    handlers.state({ status: 'paired', deviceName: 'Pixel 8' });

    mobile.closePairing();

    expect(mobile.dialogOpen.value).toBe(false);
    expect(calls.some(([name]) => name === 'cancel')).toBe(false);
  });

  it('does not re-ask GitHub for the APK on every registry event', async () => {
    // The answer only changes across releases. Folding it into refresh() would
    // hit the network on every online/offline flip of a paired phone.
    const mobile = useMobileDevices();
    mobile.ensureSubscribed();
    await mobile.loadApkRelease();
    handlers.devices(undefined);
    await vi.runAllTimersAsync();

    expect(calls.filter(([name]) => name === 'apk')).toHaveLength(1);
    expect(mobile.apkRelease.value?.availability).toBe('available');
    expect(mobile.apkError.value).toBeNull();
  });

  it('reflects what the LAN transport actually did, not what was asked for', async () => {
    // The user asks for a port; whether anything is BOUND is the socket's
    // answer. A panel that echoed the request would claim to be listening on a
    // port that was already taken.
    lanFromMain = { enabled: true, port: 47475, listening: true, addresses: ['192.168.1.20:47475'] };
    const mobile = useMobileDevices();

    await mobile.setLanConfig({ enabled: true, port: 47475 });

    expect(calls).toContainEqual(['lan', true, 47475]);
    expect(mobile.lan.value.listening).toBe(true);
    expect(mobile.lan.value.addresses).toEqual(['192.168.1.20:47475']);
  });
});
