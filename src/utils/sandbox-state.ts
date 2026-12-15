/**
 * Sandbox state — the single process-wide answer to "is this a sandbox Helm?".
 *
 * Deliberately a leaf module (no imports): `app-paths.ts` consults it to decide
 * where EVERY writable path resolves, and `app-paths.ts` is imported by the
 * logger, which computes its log directory at import time. The sandbox must
 * therefore be activated before the logger loads, and this module must never
 * pull in anything that would load it earlier. See `electron/sandbox-bootstrap.ts`.
 *
 * Module state rather than an env var so it cannot leak into spawned PTYs (a
 * test run inside a sandbox session must not see a sandboxed `validateProjectDirectory`).
 */

/**
 * Background services that are OFF in a sandbox and can be switched back on with
 * `--sandbox-enable=<name>[,<name>]`. Each one either talks to the outside world,
 * fires work unattended, or registers something machine-wide.
 */
export const SANDBOX_SERVICES = [
  'mobile-lan', // the LAN phone bridge ONLY (own port, loopback by default). BLE can never be re-enabled: the radio is the real Helm's
  'fleet', // cross-machine peer transport + discovery
  'scheduler', // scheduled tasks and keep-warm pings. NOT auto-freeze: that only flips a local flag, sends nothing, and keeps running
  'mqtt', // MQTT broker connection + trigger rules
  'updater', // GitHub release check + installer download/launch
  'voice', // voice operator session (OpenWhispr/Piper/telephony driven)
  'comfyui', // installs bundled ComfyUI tools into %LOCALAPPDATA%\Helm
] as const;

export type SandboxService = (typeof SANDBOX_SERVICES)[number];

export interface SandboxContext {
  /** Short label shown in the title prefix and badge. */
  name: string;
  /** Sandbox root — every writable path lives under here. */
  dir: string;
  /** `defaultAppDataBase()` while sandboxed; userData is `<appDataBase>/Helm`. */
  appDataBase: string;
  /** Scratch OS temp dir (TEMP/TMP/Electron `temp`). */
  tempDir: string;
  /** The one project dir a fresh sandbox knows about. */
  workspaceDir: string;
  /** The REAL app-data base — read-only: seed source and the installed hook shim. */
  realAppDataBase: string;
  /** Extra directories sessions/projects may use, named explicitly by the user. */
  allowDirs: readonly string[];
  /** Services the user re-enabled. Everything else in SANDBOX_SERVICES is off. */
  enabledServices: ReadonlySet<SandboxService>;
  /** Copy the real settings in (first run, or again when `reseed`). */
  seed: boolean;
  reseed: boolean;
  /** Fixed MCP port, else one is probed. */
  port?: number;
  /**
   * Where the sandbox's LAN phone bridge listens when `mobile-lan` is on. Loopback by default:
   * an Android emulator reaches the host's loopback as 10.0.2.2, and nothing else on the network can.
   */
  mobileHost: string;
  /** Fixed LAN bridge port (pairing listens one above it), else one is probed. */
  mobilePort?: number;
  /** Chromium remote-debugging port for headless driving/screenshots. Off unless set. */
  debugPort?: number;
}

let active: SandboxContext | null = null;

export function activateSandbox(context: SandboxContext): void {
  active = context;
}

export function deactivateSandbox(): void {
  active = null;
}

export function getActiveSandbox(): SandboxContext | null {
  return active;
}

/**
 * True when a background service may run. Always true outside a sandbox; inside
 * one, only for services the user re-enabled by flag.
 */
export function isServiceAllowed(service: SandboxService): boolean {
  return active === null || active.enabledServices.has(service);
}
