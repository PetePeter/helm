/**
 * Cache timer migration: the old short / long / no-cache settings collapse
 * into one cacheExpireMinutes on load, and the file is rewritten so the
 * legacy keys are gone. The long value wins; noPromptCache: true becomes Off (0).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as YAML from 'yaml';
import { CliTypeStore } from '../src/config/cli-type-store.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-cache-timer-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function loadFrom(types: Record<string, Record<string, unknown>>) {
  const withIdentity = Object.fromEntries(Object.entries(types).map(([id, t]) => [id, { id, displayName: id, name: id, provider: null, ...t }]));
  fs.writeFileSync(path.join(dir, 'cli-types.yaml'), YAML.stringify(withIdentity));
  const store = new CliTypeStore(dir);
  store.load();
  const onDisk = YAML.parse(fs.readFileSync(path.join(dir, 'cli-types.yaml'), 'utf8'));
  return { store, onDisk };
}

describe('cache timer migration on load', () => {
  it('keeps the long value and drops the short one', () => {
    const { store, onDisk } = loadFrom({ a: { cacheWarnMinutes: 3, cacheExpireMinutes: 90 } });
    expect(store.get('a')).toMatchObject({ cacheExpireMinutes: 90 });
    expect(onDisk.a).not.toHaveProperty('cacheWarnMinutes');
    expect(onDisk.a.cacheExpireMinutes).toBe(90);
  });

  it('a short value alone leaves the timer at Default (absent)', () => {
    const { onDisk } = loadFrom({ a: { cacheWarnMinutes: 5 } });
    expect(onDisk.a).not.toHaveProperty('cacheWarnMinutes');
    expect(onDisk.a).not.toHaveProperty('cacheExpireMinutes');
  });

  it('noPromptCache: true becomes Off (0), whatever the old timers said', () => {
    const { onDisk } = loadFrom({ a: { noPromptCache: true, cacheExpireMinutes: 90, cacheWarnMinutes: 5 } });
    expect(onDisk.a).toMatchObject({ cacheExpireMinutes: 0 });
    expect(onDisk.a).not.toHaveProperty('noPromptCache');
    expect(onDisk.a).not.toHaveProperty('cacheWarnMinutes');
  });

  it('noPromptCache: false is dropped and keeps the timer', () => {
    const { onDisk } = loadFrom({ a: { noPromptCache: false, cacheExpireMinutes: 20 } });
    expect(onDisk.a).toEqual(expect.objectContaining({ cacheExpireMinutes: 20 }));
    expect(onDisk.a).not.toHaveProperty('noPromptCache');
  });

  it('an explicit 0 stays Off', () => {
    const { onDisk } = loadFrom({ a: { cacheExpireMinutes: 0 } });
    expect(onDisk.a.cacheExpireMinutes).toBe(0);
  });
});
