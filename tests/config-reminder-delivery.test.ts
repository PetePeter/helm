/**
 * ConfigLoader reminderDelivery section (G9): absent means the shipped
 * defaults, malformed values are dropped (never crash, never misroute), and
 * setReminderDelivery round-trips through settings.yaml.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { ConfigLoader } from '../src/config/loader.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as YAML from 'yaml';
import { DEFAULT_REMINDER_MODES, REMINDER_IDS } from '../src/session/reminder-delivery';

const TEST_DIR = path.join(os.tmpdir(), '.test-reminder-delivery-' + Date.now());

function writeYaml(relativePath: string, data: unknown): void {
  const fullPath = path.join(TEST_DIR, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, YAML.stringify(data), 'utf8');
}

function readYaml<T>(relativePath: string): T {
  return YAML.parse(fs.readFileSync(path.join(TEST_DIR, relativePath), 'utf8')) as T;
}

function makeLoader(settings: Record<string, unknown> = {}): ConfigLoader {
  writeYaml('cli-types.yaml', {});
  writeYaml('bindings.yaml', {});
  writeYaml('settings.yaml', { hapticFeedback: true, notifications: true, escProtectionEnabled: true, ...settings });
  writeYaml('input-config.yaml', {});
  const loader = new ConfigLoader(TEST_DIR);
  loader.load();
  return loader;
}

describe('note pool times', () => {
  afterEach(() => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it.each([
    [undefined], ['20'], [{ warnMinutes: 20 }], [{ warnMinutes: 30, releaseMinutes: 30 }],
    [{ warnMinutes: 0, releaseMinutes: 30 }], [{ warnMinutes: 1.5, releaseMinutes: 30 }], [{ warnMinutes: 20, releaseMinutes: 5000 }],
  ])('falls back to 20 and 30 for %j', (notePool) => {
    expect(makeLoader({ notePool }).getNotePoolLimits()).toEqual({ warnMinutes: 20, releaseMinutes: 30 });
  });

  it('keeps valid times over a reload and refuses others', () => {
    const loader = makeLoader();
    loader.setNotePoolLimits({ warnMinutes: 5, releaseMinutes: 10 });
    expect(() => loader.setNotePoolLimits({ warnMinutes: 10, releaseMinutes: 5 })).toThrow(/reminder before the return/);
    expect(makeLoader(readYaml<Record<string, unknown>>('settings.yaml')).getNotePoolLimits()).toEqual({ warnMinutes: 5, releaseMinutes: 10 });
  });
});

describe('reminderDelivery settings', () => {
  afterEach(() => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('returns an empty override set when the section is absent', () => {
    const loader = makeLoader();
    expect(loader.getReminderDelivery()).toEqual({});
  });

  it('returns valid overrides and drops malformed values', () => {
    const loader = makeLoader({
      reminderDelivery: { helmMsgRules: 'pty', remoteChatInstruction: 'nonsense' },
    });
    expect(loader.getReminderDelivery()).toEqual({ helmMsgRules: 'pty' });
  });

  it('drops unknown reminder ids entirely', () => {
    const loader = makeLoader({ reminderDelivery: { noSuchReminder: 'off' } });
    expect(loader.getReminderDelivery()).toEqual({});
  });

  it('degrades to empty when the section is not an object', () => {
    const loader = makeLoader({ reminderDelivery: 'hook' });
    expect(loader.getReminderDelivery()).toEqual({});
  });

  it('setReminderDelivery merges, persists and round-trips', () => {
    const loader = makeLoader();
    loader.setReminderDelivery({ helmMsgRules: 'off' });
    expect(loader.getReminderDelivery()).toEqual({ helmMsgRules: 'off' });

    loader.setReminderDelivery({ remoteChatInstruction: 'hook' });
    expect(loader.getReminderDelivery()).toEqual({ helmMsgRules: 'off', remoteChatInstruction: 'hook' });

    // Persisted: a fresh loader over the same dir reads the same overrides.
    const reloaded = makeLoader(readYaml<Record<string, unknown>>('settings.yaml'));
    expect(reloaded.getReminderDelivery()).toEqual({ helmMsgRules: 'off', remoteChatInstruction: 'hook' });
  });

  it('setReminderDelivery ignores invalid values rather than storing them', () => {
    const loader = makeLoader();
    loader.setReminderDelivery({ helmMsgRules: 'carrier-pigeon' as never, remoteChatInstruction: 'hook' });
    expect(loader.getReminderDelivery()).toEqual({ remoteChatInstruction: 'hook' });
  });

  it('the defaults cover exactly the shipped reminder ids', () => {
    expect(Object.keys(DEFAULT_REMINDER_MODES).sort()).toEqual([...REMINDER_IDS].sort());
  });
});
