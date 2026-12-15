/**
 * Isolation policy on the sandbox's own settings: own MCP port and token, the
 * opt-in services off, and a port that never collides with the real instance.
 */
import { createServer } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { enforceSandboxSettings, isPortFree, pickSandboxPort, readRealMcpIdentity } from '../../src/utils/sandbox.js';

let root: string;
let settingsFile: string;

const read = () => YAML.parse(readFileSync(settingsFile, 'utf8')) as Record<string, any>;
const none = new Set<never>();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'helm-sandbox-enforce-'));
  settingsFile = join(root, 'config', 'settings.yaml');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('enforceSandboxSettings', () => {
  it('writes the sandbox\'s own MCP endpoint with a fresh token when there is no settings file', () => {
    const result = enforceSandboxSettings(settingsFile, { enabledServices: none }, { port: 47650 });
    expect(read().mcp).toEqual({ enabled: true, port: 47650, authToken: result.token });
    expect(result.token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('replaces a copied real token and port (seed leaked them)', () => {
    const realToken = 'r'.repeat(64);
    mkdirSync(join(root, 'config'), { recursive: true });
    writeFileSync(settingsFile, YAML.stringify({ mcp: { enabled: false, port: 47421, authToken: realToken } }));
    const result = enforceSandboxSettings(settingsFile, { enabledServices: none }, { port: 47650, realToken });
    expect(result.token).not.toBe(realToken);
    expect(read().mcp).toMatchObject({ enabled: true, port: 47650, authToken: result.token });
  });

  it('keeps its own token across restarts so an agent\'s sandbox.json stays valid', () => {
    const first = enforceSandboxSettings(settingsFile, { enabledServices: none }, { port: 47650 });
    const second = enforceSandboxSettings(settingsFile, { enabledServices: none }, { port: 47650 });
    expect(second.token).toBe(first.token);
    expect(second.changed).toBe(false);
  });

  it('switches phone LAN, fleet, voice operator and update checks off, preserving the rest of each section', () => {
    mkdirSync(join(root, 'config'), { recursive: true });
    writeFileSync(settingsFile, YAML.stringify({
      mobileLan: { enabled: true, port: 47475 },
      fleet: { enabled: true, host: '0.0.0.0', port: 47474 },
      operator: { enabled: true, cliType: 'abc', rules: 'keep' },
      updateCheck: 'auto',
      notifications: true,
    }));
    enforceSandboxSettings(settingsFile, { enabledServices: none }, { port: 47650 });
    expect(read()).toMatchObject({
      mobileLan: { enabled: false, port: 47475 },
      fleet: { enabled: false, port: 47474 },
      operator: { enabled: false, cliType: 'abc', rules: 'keep' },
      updateCheck: 'manual',
      notifications: true,
    });
  });

  it('leaves a service alone when the user re-enabled it by flag', () => {
    mkdirSync(join(root, 'config'), { recursive: true });
    writeFileSync(settingsFile, YAML.stringify({ mobileLan: { enabled: true, port: 47475 }, updateCheck: 'auto' }));
    enforceSandboxSettings(settingsFile, { enabledServices: new Set(['mobile-lan', 'updater'] as const) }, { port: 47650, mobilePort: 47710 });
    expect(read()).toMatchObject({ mobileLan: { enabled: true, port: 47710 }, updateCheck: 'auto' });
  });

  it('the phone bridge gets the sandbox\'s OWN port, never the seeded/real one', () => {
    mkdirSync(join(root, 'config'), { recursive: true });
    writeFileSync(settingsFile, YAML.stringify({ mobileLan: { enabled: false, port: 47475 } }));
    enforceSandboxSettings(settingsFile, { enabledServices: new Set(['mobile-lan'] as const) }, { port: 47650, mobilePort: 47710 });
    expect(read().mobileLan).toEqual({ enabled: true, port: 47710 });
  });

  it('fails closed: mobile-lan enabled but no sandbox port chosen leaves the bridge OFF, not on the real port', () => {
    mkdirSync(join(root, 'config'), { recursive: true });
    writeFileSync(settingsFile, YAML.stringify({ mobileLan: { enabled: true, port: 47475 } }));
    enforceSandboxSettings(settingsFile, { enabledServices: new Set(['mobile-lan'] as const) }, { port: 47650 });
    expect(read().mobileLan).toMatchObject({ enabled: false });
  });
});

describe('pickSandboxPort', () => {
  it('is stable for a sandbox name and stays in the sandbox range', async () => {
    const first = await pickSandboxPort({ name: 'ux-review' });
    const second = await pickSandboxPort({ name: 'ux-review' });
    expect(second).toBe(first);
    expect(first).toBeGreaterThanOrEqual(47600);
    expect(first).toBeLessThan(47700);
  });

  it('never picks the real instance\'s port, and walks past busy ports', async () => {
    const preferred = await pickSandboxPort({ name: 'n' }, { isFree: async () => true });
    const skipped = await pickSandboxPort({ name: 'n' }, { realPort: preferred, isFree: async () => true });
    expect(skipped).not.toBe(preferred);
    const busy = await pickSandboxPort({ name: 'n' }, { isFree: async port => port !== preferred });
    expect(busy).not.toBe(preferred);
  });

  it('refuses an explicit --sandbox-port equal to the real port', async () => {
    await expect(pickSandboxPort({ name: 'n', port: 47421 }, { realPort: 47421 })).rejects.toThrow(/real Helm MCP port/);
  });

  it('really skips a port something is listening on', async () => {
    const preferred = await pickSandboxPort({ name: 'live' });
    const squatter = createServer();
    await new Promise<void>(resolve => squatter.listen(preferred, '127.0.0.1', resolve));
    try {
      expect(await isPortFree(preferred)).toBe(false);
      expect(await pickSandboxPort({ name: 'live' })).not.toBe(preferred);
    } finally {
      await new Promise(resolve => squatter.close(resolve));
    }
  });

  it('reads the real instance\'s port and token read-only', () => {
    const realBase = join(root, 'real');
    mkdirSync(join(realBase, 'Helm', 'config'), { recursive: true });
    writeFileSync(join(realBase, 'Helm', 'config', 'settings.yaml'), YAML.stringify({ mcp: { port: 47421, authToken: 'tok' } }));
    expect(readRealMcpIdentity(realBase)).toEqual({ port: 47421, authToken: 'tok' });
    expect(readRealMcpIdentity(join(root, 'nowhere'))).toEqual({});
  });
});
