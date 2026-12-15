/**
 * --sandbox-mobile: the sandbox's own LAN phone bridge. Real SocketLinkTransport on a real
 * loopback socket, real MobilePairing, real SecureChannel on the phone end, real device and
 * secret stores. Proves: it can pair, it keeps its own identity and stores, it is reachable
 * only from this machine, and the real instance's paired phones never see it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createServer, type Socket } from 'node:net';
import { hostname, networkInterfaces, tmpdir } from 'node:os';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { SocketLinkTransport, mobilePairingPort } from '../../src/mobile/lan/socket-link-transport.js';
import { MobilePairing } from '../../src/mobile/mobile-pairing.js';
import { MobileDeviceStore } from '../../src/mobile/mobile-device-store.js';
import { SecureChannel, type BytePipe } from '../../src/mobile/secure-channel.js';
import { SecretStore } from '../../src/mcp/peer/secret-store.js';
import type { MobileLink } from '../../src/mobile/mobile-link.js';
import { getGlobalPersistencePaths } from '../../src/session/persistence-paths.js';
import { activateSandbox, deactivateSandbox } from '../../src/utils/sandbox-state.js';
import { getConfigDir } from '../../src/utils/app-paths.js';
import {
  EMULATOR_HOST,
  describeSandboxMobile,
  enforceSandboxSettings,
  isPathInside,
  pickSandboxMobilePort,
  resolveSandboxContext,
  sandboxMobileAddresses,
  sandboxMobileMachineId,
} from '../../src/utils/sandbox.js';

let root: string;
const open: Array<() => void | Promise<void>> = [];

function sandboxContext(extra: string[] = []) {
  return resolveSandboxContext({
    argv: ['electron', '.', `--sandbox=${join(root, 'box')}`, '--sandbox-name=emu', '--sandbox-mobile', ...extra],
    env: {},
    realAppDataBase: join(root, 'real'),
  })!;
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'helm-sandbox-mobile-')); });
afterEach(async () => {
  deactivateSandbox();
  for (const close of open.splice(0)) await close();
  rmSync(root, { recursive: true, force: true });
});

describe('phone bridge ports', () => {
  it('uses a pair of ports clear of the real instance\'s phone ports, stable per sandbox', async () => {
    const ctx = sandboxContext();
    const port = await pickSandboxMobilePort(ctx, { realPort: 47475, isFree: async () => true });
    expect(port).toBeGreaterThanOrEqual(47700);
    expect([port, port + 1]).not.toContain(47475);
    expect([port, port + 1]).not.toContain(47476);
    expect(await pickSandboxMobilePort(ctx, { realPort: 47475, isFree: async () => true })).toBe(port);
  });

  it('needs BOTH the phone port and the pairing port free', async () => {
    const ctx = sandboxContext();
    const first = await pickSandboxMobilePort(ctx, { isFree: async () => true });
    const next = await pickSandboxMobilePort(ctx, { isFree: async port => port !== first + 1 });
    expect(next).not.toBe(first);
    expect(next).not.toBe(first + 1);
  });

  it('even when the real ports sit inside the sandbox range, never lands on or adjacent to them', async () => {
    const ctx = sandboxContext();
    const preferred = await pickSandboxMobilePort(ctx, { isFree: async () => true });
    const avoided = await pickSandboxMobilePort(ctx, { realPort: preferred, isFree: async () => true });
    expect([avoided, avoided + 1]).not.toContain(preferred);
    expect([avoided, avoided + 1]).not.toContain(preferred + 1);
    await expect(pickSandboxMobilePort({ ...ctx, mobilePort: 47475 }, { realPort: 47475 })).rejects.toThrow(/overlaps the real/);
  });

  it('publishes where an emulator dials: 10.0.2.2 + the pairing port', () => {
    const info = describeSandboxMobile(sandboxContext(), 47710);
    expect(info).toMatchObject({
      host: '127.0.0.1', port: 47710, pairingPort: 47711,
      emulatorAddress: `${EMULATOR_HOST}:47710`, emulatorPairingAddress: `${EMULATOR_HOST}:47711`,
    });
  });
});

describe('what the phone is told', () => {
  it('advertises the emulator alias while bound to loopback, the LAN addresses when bound wider, nothing when unbound', () => {
    const lan = (port: number) => [`192.168.1.20:${port}`];
    expect(sandboxMobileAddresses(sandboxContext(), 47710, lan)).toEqual(['10.0.2.2:47710']);
    expect(sandboxMobileAddresses(sandboxContext(['--sandbox-mobile-host=0.0.0.0']), 47710, lan)).toEqual(['192.168.1.20:47710']);
    expect(sandboxMobileAddresses(sandboxContext(), null, lan)).toEqual([]);
  });

  it('identifies as a different machine than the real Helm, so a phone paired to both keeps two records', () => {
    const id = sandboxMobileMachineId(hostname(), sandboxContext());
    expect(id).not.toBe(hostname());
    expect(id).toContain('emu');
  });
});

describe('own stores', () => {
  it('device and secret stores resolve under the sandbox dir, and settings carry the sandbox port only', () => {
    const ctx = sandboxContext();
    activateSandbox(ctx);
    const files = getGlobalPersistencePaths(getConfigDir(''));
    for (const file of [files.mobileDevicesFile, files.mobileSecretsFile, files.mobileChatJournalFile, files.mobileAuditFile]) {
      expect(isPathInside(ctx.dir, file), file).toBe(true);
    }
    mkdirSync(join(ctx.dir, 'config'), { recursive: true });
    const settingsFile = join(ctx.dir, 'config', 'settings.yaml');
    writeFileSync(settingsFile, YAML.stringify({ mobileLan: { enabled: true, port: 47475 } }));
    enforceSandboxSettings(settingsFile, ctx, { port: 47650, mobilePort: 47710 });
    expect(YAML.parse(readFileSync(settingsFile, 'utf8')).mobileLan).toEqual({ enabled: true, port: 47710 });
  });
});

/** A BytePipe over a raw client socket — the phone's end. */
function phonePipe(socket: Socket): BytePipe {
  return {
    write: (data: Buffer) => { socket.write(data); },
    onData: (handler: (chunk: Buffer) => void) => { socket.on('data', handler); },
    onClose: (handler: () => void) => { socket.on('close', handler); },
    close: () => { socket.destroy(); },
  } as BytePipe;
}

describe('pairing an emulator with the sandbox over the real LAN bridge', () => {
  /** Two independent installs: the sandbox's own stores, and a "real" one that must stay untouched. */
  function stores(dir: string) {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'mobile-devices.json');
    const devices = new MobileDeviceStore((list) => writeFileSync(file, JSON.stringify(list)));
    return { devices, secrets: new SecretStore(), file };
  }

  it('pairs through a loopback-only bridge, persists in the sandbox store, and the real store never sees it', async () => {
    const ctx = sandboxContext();
    const sandbox = stores(join(ctx.dir, 'config'));
    const real = stores(join(root, 'real', 'Helm', 'config'));
    const machineId = sandboxMobileMachineId(hostname(), ctx);
    const pairing = new MobilePairing({ deviceStore: sandbox.devices, secretStore: sandbox.secrets, machineId });

    // The bridge exactly as handlers.ts builds it: pairing-only listener, bound to the sandbox host.
    const transport = new SocketLinkTransport({ port: 0, host: ctx.mobileHost, pairingOnly: true, logger: () => {} });
    const links: MobileLink[] = [];
    transport.on('link', (link: MobileLink) => links.push(link));
    await transport.start();
    open.push(() => transport.stop());
    const port = transport.boundPort!;

    pairing.start(); // mobile_pair_start
    const socket = connect({ port, host: '127.0.0.1' }); // the emulator's 10.0.2.2 lands on host loopback
    open.push(() => void socket.destroy());
    const phone = SecureChannel.open({ pipe: phonePipe(socket), role: 'responder', machineId: 'emulator-pixel-7' });
    await new Promise<void>(resolve => { const t = setInterval(() => { if (links.length) { clearInterval(t); resolve(); } }, 5); });
    await pairing.offerLink(links[0]);
    const channel = await phone;

    // mobile_pair_status: the SAS to compare; mobile_pair_confirm: the user's yes.
    expect(pairing.getState().status).toBe('awaiting-sas');
    expect(pairing.getState().sas).toBe(channel.sas);
    expect(channel.peerMachine).toBe(machineId); // the phone sees the SANDBOX's identity, not the host's
    channel.confirmSas(true);
    pairing.confirm(true);

    expect(pairing.getState().status).toBe('paired');
    expect(sandbox.devices.getByMachineId('emulator-pixel-7')).toBeDefined();
    expect(existsSync(sandbox.file)).toBe(true);
    expect(isPathInside(ctx.dir, sandbox.file)).toBe(true);
    // ...and the real install's device list is exactly as it was: empty, nothing persisted.
    expect(real.devices.list()).toEqual([]);
    expect(existsSync(real.file)).toBe(false);
    expect(real.secrets.exportAll()).toEqual({});
    channel.close('test done');
  });

  it('is unreachable from anywhere but this machine (bound to loopback, not the LAN interface)', async () => {
    const ctx = sandboxContext();
    const transport = new SocketLinkTransport({ port: 0, host: ctx.mobileHost, logger: () => {} });
    await transport.start();
    open.push(() => transport.stop());
    const port = transport.boundPort!;

    const dial = (host: string) => new Promise<boolean>((resolve) => {
      const socket = connect({ port, host });
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    expect(await dial('127.0.0.1')).toBe(true);
    const lanAddress = Object.values(networkInterfaces()).flat()
      .find(entry => entry && entry.family === 'IPv4' && !entry.internal)?.address;
    if (lanAddress) expect(await dial(lanAddress)).toBe(false);
  });

  it('the real instance\'s phone port is never bound by the sandbox bridge', async () => {
    const squatter = createServer();
    await new Promise<void>(resolve => squatter.listen(0, '127.0.0.1', resolve));
    open.push(() => new Promise<void>(resolve => squatter.close(() => resolve())));
    const realPort = (squatter.address() as { port: number }).port;
    // A bridge on its own port starts fine while the "real" port is occupied by someone else.
    const ctx = sandboxContext();
    const own = await pickSandboxMobilePort(ctx, { realPort });
    const transport = new SocketLinkTransport({ port: own, host: ctx.mobileHost, logger: () => {} });
    await transport.start();
    open.push(() => transport.stop());
    expect(transport.boundPort).toBe(own);
    expect([own, mobilePairingPort(own)]).not.toContain(realPort);
  });
});
