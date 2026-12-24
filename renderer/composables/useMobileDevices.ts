/**
 * useMobileDevices — reactive state for the Settings → Mobile tab.
 *
 * Module-singleton refs shared by MobileTab and MobilePairingDialog, mirroring
 * usePeers: ensureSubscribed() wires every mobile event once and does an initial
 * refresh; actions delegate to mobileClient and defensively re-refresh so the UI
 * stays consistent even if an event is missed.
 *
 * The SAS digits held here are a KDF OUTPUT and safe to display. No PSK ever
 * reaches the renderer — the main process does not send one.
 */
import { ref } from 'vue';
import { mobileClient, eventsClient } from '../ipc/clients.js';

export interface MobileDeviceItem {
  id: string;
  machineId: string;
  userProfileId: string;
  name: string;
  allow: string[];
  enabled: boolean;
  online: boolean;
  createdAt: number;
  lastSeenAt?: number;
}

export type MobilePairingStatus = 'idle' | 'scanning' | 'awaiting-sas' | 'paired' | 'failed';

export interface MobilePairingState {
  status: MobilePairingStatus;
  sas?: string;
  /** Confirmed here; the phone's user has not confirmed yet. */
  confirmed?: boolean;
  deviceName?: string;
  reason?: string;
}

/** How long the "paired" confirmation stays up before the dialog closes itself. */
export const PAIRED_DISMISS_MS = 1500;

/** How the tab renders the LAN panel. */
export interface MobileLanView {
  enabled: boolean;
  port: number;
  listening: boolean;
  /** `host:port` strings to read off and type into the phone. */
  addresses: string[];
  /** `host:port` a NEW phone types into "Pair over Wi-Fi"; empty while LAN is off. */
  pairingAddresses: string[];
}

/** How the tab renders the "install it on your phone" panel. */
export interface ApkReleaseView {
  version: string;
  url: string;
  qrPayload: string;
  availability: 'available' | 'missing' | 'unknown';
  note: string;
}

const devices = ref<MobileDeviceItem[]>([]);
const pairing = ref<MobilePairingState>({ status: 'idle' });
const dialogOpen = ref(false);
const apkRelease = ref<ApkReleaseView | null>(null);
/** Why there is no download to offer. Null while loading or once one exists. */
const apkError = ref<string | null>(null);

/**
 * The LAN transport's settings and live bind state (P-0752).
 *
 * `listening` is NOT `enabled`: enabled-but-unbound is a real state (no paired
 * phone yet, or a port already taken) and the panel must be able to say so.
 */
const EMPTY_LAN: MobileLanView = { enabled: false, port: 0, listening: false, addresses: [], pairingAddresses: [] };
const lan = ref<MobileLanView>({ ...EMPTY_LAN });

let subscribed = false;
let dismissTimer: ReturnType<typeof setTimeout> | null = null;

function cancelDismiss(): void {
  if (dismissTimer !== null) {
    clearTimeout(dismissTimer);
    dismissTimer = null;
  }
}

async function refresh(): Promise<void> {
  try {
    devices.value = await mobileClient.mobileList();
    await refreshLan();
  } catch {
    // A profile switch can invalidate an in-flight read after this tab subscribed.
    devices.value = [];
    lan.value = { ...EMPTY_LAN };
  }
}

/** Re-read the LAN panel. Separate so a toggle can settle it without a full load. */
async function refreshLan(): Promise<void> {
  try {
    lan.value = await mobileClient.mobileLanConfig();
  } catch {
    lan.value = { ...EMPTY_LAN };
  }
}

/**
 * Persist and hot-apply the LAN settings, then re-read what actually happened.
 *
 * The re-read is the point: the user asked for a port, and the answer to
 * "is it bound" comes from the socket, not from the request.
 */
async function setLanConfig(config: { enabled: boolean; port: number }): Promise<void> {
  await mobileClient.mobileSetLanConfig(config);
  await refreshLan();
}

/** Wire every mobile event exactly once, then do the initial load. */
function ensureSubscribed(): void {
  if (subscribed) return;
  subscribed = true;

  eventsClient.onMobileDevicesChanged(() => { void refresh(); });
  eventsClient.onMobilePairingState((state: MobilePairingState) => {
    pairing.value = state;
    // A successful pair closes the dialog on its own, so the user is not left
    // dismissing a modal that has nothing left to say.
    if (state.status === 'paired') {
      cancelDismiss();
      dismissTimer = setTimeout(() => {
        dialogOpen.value = false;
        dismissTimer = null;
      }, PAIRED_DISMISS_MS);
    }
    void refresh();
  });

  void refresh();
  void mobileClient.mobilePairingState().then((state: MobilePairingState) => {
    // A dialog opened mid-flow (or after a renderer reload) picks up the truth.
    if (state.status !== 'idle') pairing.value = state;
  }).catch(() => { pairing.value = { status: 'idle' }; });
}

/**
 * Load the APK download for the running Helm. Separate from `refresh()` because
 * it costs a network round-trip and the answer only changes across releases —
 * re-running it on every registry event would hit GitHub for nothing.
 */
async function loadApkRelease(): Promise<void> {
  const result = await mobileClient.mobileApkRelease();
  if (!result.ok) {
    // No silent blank panel: the tab says why there is nothing to scan.
    apkRelease.value = null;
    apkError.value = result.reason;
    return;
  }
  apkError.value = null;
  apkRelease.value = {
    version: result.version,
    url: result.url,
    qrPayload: result.qrPayload,
    availability: result.availability,
    note: result.note,
  };
}

async function startPairing(): Promise<{ ok: boolean; reason?: string }> {
  cancelDismiss();
  dialogOpen.value = true;
  pairing.value = { status: 'scanning' };
  // The dialog offers the Wi-Fi address too; read it fresh in case the DHCP lease moved.
  void refreshLan();
  const result = await mobileClient.mobileStartPairing();
  if (!result.ok) pairing.value = { status: 'failed', reason: result.reason };
  return result;
}

async function confirmPairing(accepted: boolean): Promise<void> {
  await mobileClient.mobileConfirmPairing(accepted);
  await refresh();
}

async function cancelPairing(): Promise<void> {
  cancelDismiss();
  await mobileClient.mobileCancelPairing();
  dialogOpen.value = false;
  pairing.value = { status: 'idle' };
}

/** Close the dialog without abandoning a pairing that already succeeded. */
function closePairing(): void {
  cancelDismiss();
  dialogOpen.value = false;
  pairing.value = { status: 'idle' };
}

async function setAllowList(deviceId: string, allow: string[]): Promise<void> {
  await mobileClient.mobileSetAllowList(deviceId, allow);
  await refresh();
}

async function setEnabled(deviceId: string, enabled: boolean): Promise<void> {
  await mobileClient.mobileSetEnabled(deviceId, enabled);
  await refresh();
}

async function revoke(deviceId: string): Promise<void> {
  await mobileClient.mobileRevoke(deviceId);
  await refresh();
}

/**
 * TEST ONLY: drop the module singleton so each test starts from empty state.
 * Not used by production code — the singleton persists for the app's lifetime.
 */
export function resetMobileDevicesStateForTesting(): void {
  cancelDismiss();
  subscribed = false;
  devices.value = [];
  pairing.value = { status: 'idle' };
  dialogOpen.value = false;
  apkRelease.value = null;
  apkError.value = null;
  lan.value = { ...EMPTY_LAN };
}

export function useMobileDevices() {
  return {
    devices,
    pairing,
    dialogOpen,
    ensureSubscribed,
    refresh,
    startPairing,
    confirmPairing,
    cancelPairing,
    closePairing,
    setAllowList,
    setEnabled,
    revoke,
    apkRelease,
    apkError,
    loadApkRelease,
    lan,
    refreshLan,
    setLanConfig,
  };
}
