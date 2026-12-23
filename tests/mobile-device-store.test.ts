/**
 * MobileDeviceStore — registry behaviour and the YAML round-trip.
 *
 * The round-trip tests exist because the fleet registry lost `machineId` on load
 * once: a peer that lost its key could no longer be found, so re-pairing forked a
 * duplicate entry and orphaned the original PSK. The mobile registry is keyed on
 * machineId for the same reason, so the same regression is worth guarding here.
 */

import { describe, it, expect } from 'vitest';
import * as YAML from 'yaml';
import { MobileDeviceStore } from '../src/mobile/mobile-device-store.js';
import { sanitizeMobileDevices } from '../src/mobile/mobile-device-sanitize.js';
import type { MobileDevice } from '../src/types/mobile-device.js';

const clock = () => 1_700_000_000_000;

function makeStore(persist?: (devices: MobileDevice[]) => void): MobileDeviceStore {
  return new MobileDeviceStore(persist, clock);
}

function addPixel(store: MobileDeviceStore): MobileDevice {
  return store.add({
    machineId: 'phone-machine-1',
    name: 'Pixel 8',
    deviceId: 'aa:bb:cc:dd:ee:ff',
    pskRef: 'mobile-phone-machine-1',
    allow: ['session_*'],
  });
}

describe('MobileDeviceStore', () => {

  it('upserts by machineId in place rather than forking a duplicate', () => {
    const store = makeStore();
    const first = addPixel(store);

    // A reconnect after Android rotated the advertised BLE address.
    const second = store.upsertByMachineId({
      machineId: 'phone-machine-1',
      name: 'Pixel 8',
      deviceId: '11:22:33:44:55:66',
      pskRef: 'mobile-phone-machine-1',
    });

    expect(store.list()).toHaveLength(1);
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.deviceId).toBe('11:22:33:44:55:66');
  });

  it('preserves the allow-list across a re-pair that does not supply one', () => {
    const store = makeStore();
    addPixel(store);

    const repaired = store.upsertByMachineId({
      machineId: 'phone-machine-1',
      name: 'Pixel 8',
      pskRef: 'mobile-phone-machine-1',
    });

    expect(repaired.allow).toEqual(['session_*']);
  });

  it('preserves a profile binding on re-pair and allows an explicit reassignment', () => {
    const store = makeStore();
    const first = store.add({
      machineId: 'phone-machine-1', name: 'Pixel 8', pskRef: 'mobile-phone-machine-1', userProfileId: '2',
    });
    const repaired = store.upsertByMachineId({
      machineId: 'phone-machine-1', name: 'Pixel 8', pskRef: 'mobile-phone-machine-1',
    });

    expect(repaired.id).toBe(first.id);
    expect(repaired.userProfileId).toBe('2');
    expect(store.update(first.id, { userProfileId: '1' })?.userProfileId).toBe('1');
  });

  it('denies by default: unknown device, empty allow-list, or disabled device', () => {
    const store = makeStore();
    const device = addPixel(store);

    expect(store.isToolAllowed(device.id, 'session_list')).toBe(true);
    expect(store.isToolAllowed('no-such-device', 'session_list')).toBe(false);

    store.update(device.id, { allow: [] });
    expect(store.isToolAllowed(device.id, 'session_list')).toBe(false);

    store.update(device.id, { allow: ['session_*'], enabled: false });
    expect(store.isToolAllowed(device.id, 'session_list')).toBe(false);
  });

  it('round-trips through YAML without dropping a field', () => {
    const store = makeStore();
    const device = store.add({
      machineId: 'phone-machine-1',
      name: 'Pixel 8',
      deviceId: 'aa:bb:cc:dd:ee:ff',
      pskRef: 'mobile-phone-machine-1',
      allow: ['session_*', 'artifact_get'],
      enabled: false,
      userProfileId: '2',
    });
    store.update(device.id, { lastSeenAt: 1_700_000_123_456 });

    const exported = store.exportAll();
    const reloaded = makeStore();
    reloaded.importAll(sanitizeMobileDevices(
      (YAML.parse(YAML.stringify({ devices: exported })) as { devices: unknown }).devices,
    ));

    expect(reloaded.exportAll()).toEqual(exported);
    // Named explicitly: these are the fields whose silent loss forked duplicates.
    const restored = reloaded.getByMachineId('phone-machine-1');
    expect(restored?.machineId).toBe('phone-machine-1');
    expect(restored?.enabled).toBe(false);
    expect(restored?.lastSeenAt).toBe(1_700_000_123_456);
    expect(restored?.deviceId).toBe('aa:bb:cc:dd:ee:ff');
    expect(restored?.userProfileId).toBe('2');
  });

  it('keeps saved grants for removed tools while loading the remaining permissions', () => {
    const original = makeStore();
    const device = original.add({
      machineId: 'phone-machine-1',
      name: 'Pixel 8',
      pskRef: 'mobile-phone-machine-1',
      allow: ['context_get', 'session_list'],
    });
    const reloaded = makeStore();
    reloaded.importAll(sanitizeMobileDevices(original.exportAll(), clock));

    expect(reloaded.get(device.id)?.allow).toEqual(['context_get', 'session_list']);
    expect(reloaded.isToolAllowed(device.id, 'session_list')).toBe(true);
    expect(reloaded.isToolAllowed(device.id, 'context_get')).toBe(true);
  });

  it('never writes secret material into the registry snapshot', () => {
    const store = makeStore();
    addPixel(store);
    const yaml = YAML.stringify({ devices: store.exportAll() });

    expect(yaml).toContain('pskRef');
    expect(yaml).toContain('mobile-phone-machine-1');
    // Only the opaque reference — no key material, under any spelling.
    expect(yaml).not.toMatch(/\bpsk:/);
    expect(yaml).not.toMatch(/\bsecret\b/i);
  });
});

describe('MobileDeviceStore.adoptReportedName', () => {
  function addUnnamed(store: MobileDeviceStore): MobileDevice {
    // LAN pairing has no advertised name, so the record falls back to the machineId.
    return store.add({ machineId: 'b1c2-uuid', name: 'b1c2-uuid', pskRef: 'mobile-b1c2-uuid', allow: [] });
  }

  it('never overwrites a real name — a user rename or an advertised one wins', () => {
    const store = makeStore();
    const device = addPixel(store);
    expect(store.adoptReportedName(device.id, 'Something Else')).toBe(false);
    expect(store.get(device.id)?.name).toBe(device.name);
  });

  it('treats the report as untrusted: strips control characters, caps the length, ignores blanks', () => {
    const store = makeStore();
    const device = addUnnamed(store);
    expect(store.adoptReportedName(device.id, ' \u0007\n ')).toBe(false);
    expect(store.get(device.id)?.name).toBe('b1c2-uuid');
    expect(store.adoptReportedName(device.id, `Pix\u0000el\n${'x'.repeat(200)}`)).toBe(true);
    const name = store.get(device.id)!.name;
    expect(name.startsWith('Pix el ')).toBe(true);
    expect(name.length).toBeLessThanOrEqual(64);
  });
});

describe('sanitizeMobileDevices', () => {
  it('drops entries that are not structurally sound', () => {
    const sane = sanitizeMobileDevices([
      { id: 'a', machineId: 'm1', name: 'Phone', pskRef: 'r', allow: [], createdAt: 1 },
      { id: '', machineId: 'm2', name: 'No id', pskRef: 'r', allow: [], createdAt: 1 },
      { id: 'c', name: 'No machineId', pskRef: 'r', allow: [], createdAt: 1 },
      'not an object',
      null,
    ], clock);

    expect(sane.map((d: MobileDevice) => d.id)).toEqual(['a']);
  });

  it('coerces a corrupt allow-list to a safe empty list rather than throwing', () => {
    const sane = sanitizeMobileDevices([
      { id: 'a', machineId: 'm1', name: 'Phone', pskRef: 'r', allow: 'session_*', createdAt: 1 },
      { id: 'b', machineId: 'm2', name: 'Phone', pskRef: 'r', allow: ['ok', 7, null], createdAt: 1 },
    ], clock);

    expect(sane[0].allow).toEqual([]);
    expect(sane[1].allow).toEqual(['ok']);
  });
});
