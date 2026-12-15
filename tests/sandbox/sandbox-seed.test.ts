/**
 * Seeding copies SETTINGS only and never writes the source. Real seeder against
 * a throwaway "real install" tree shaped like the real %APPDATA%\Helm layout.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import * as YAML from 'yaml';
import { SANDBOX_SEED_MARKER, SEED_DROPPED_SETTINGS_KEYS, seedSandboxSettings } from '../../src/utils/sandbox.js';

let root: string;
let realBase: string;
let sandboxBase: string;
let sandboxDir: string;

const REAL_SETTINGS = {
  activeProfile: 'default',
  notifications: true,
  onboardingCompleted: true,
  editorPrefs: { theme: 'solarized' },
  hookInjections: { sessionInstructions: 'custom' },
  mcp: { enabled: true, port: 47421, authToken: 'REAL-SHARED-BEARER-TOKEN' },
  mobileLan: { enabled: true, port: 47475 },
  fleet: { enabled: true, host: '0.0.0.0', port: 47474 },
  operator: { enabled: true, cliType: 'abc' },
  sessionGroups: { groups: ['real-session-id'] },
  workspaceLayout: { tree: 'refs real sessions' },
  sidebar: { width: 1200, x: 10, y: 10 },
  filterPreferences: { project: 'real-project-id' },
};

function write(file: string, content: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
}

function buildRealInstall(): void {
  const helm = join(realBase, 'Helm');
  write(join(helm, 'config', 'settings.yaml'), YAML.stringify(REAL_SETTINGS));
  write(join(helm, 'config', 'input-config.yaml'), 'chipActions: []\n');
  write(join(helm, 'config', 'mobile-secrets.yaml'), 'psk: SECRET\n');
  write(join(helm, 'config', 'mobile-devices.yaml'), 'devices: []\n');
  write(join(helm, 'config', 'peer-secrets.yaml'), 'peer: SECRET\n');
  write(join(helm, 'config', 'mobile-chat-journal.json'), '{"big":"journal"}');
  write(join(helm, 'config', 'user-profiles.yaml'), 'profiles: []\n');
  write(join(helm, 'config', 'hooks', 'helm-hook.exe'), 'binary');
  const profile = join(helm, 'profiles', '1', 'config');
  write(join(profile, 'cli-types.yaml'), 'tools: {}\n');
  write(join(profile, 'cli-types.yaml.backup-1'), 'old');
  write(join(profile, 'profiles', 'default.yaml'), 'bindings: {}\n');
  write(join(profile, 'profiles', 'default.yaml.bak-2026'), 'old');
  // The data the user said must never be touched or copied.
  write(join(profile, 'projects.json'), '{"projects":[{"id":"p1","canonicalPath":"X:/real-repo"}]}');
  write(join(profile, 'plans', 'P-1.json'), '{}');
  write(join(profile, 'plan-sequences.json'), '{}');
  write(join(profile, 'plan-contexts.json'), '{}');
  write(join(profile, 'memories.json'), '[]');
  write(join(profile, 'sessions.yaml'), 'sessions: [real]\n');
  write(join(profile, 'artifacts.yaml'), 'big');
  write(join(profile, 'artifact-attachments', 'a.bin'), 'bin');
  write(join(profile, 'scheduled-tasks.yaml'), 'tasks: [real]\n');
  write(join(profile, 'mqtt-triggers.yaml'), 'broker: real\n');
  write(join(helm, 'logs', 'helm.log'), 'log');
}

/** path -> content hash + mtime, for every file under dir. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      const stat = statSync(full);
      out[relative(dir, full)] = `${createHash('sha1').update(readFileSync(full)).digest('hex')}@${stat.mtimeMs}`;
    }
  };
  walk(dir);
  return out;
}

function listFiles(dir: string): string[] {
  return Object.keys(existsSync(dir) ? snapshot(dir) : {}).map(p => p.replace(/\\/g, '/')).sort();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'helm-sandbox-seed-'));
  realBase = join(root, 'real');
  sandboxDir = join(root, 'box');
  sandboxBase = join(sandboxDir, 'appdata');
  buildRealInstall();
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const seed = (force = false) => seedSandboxSettings({ dir: sandboxDir, appDataBase: sandboxBase, realAppDataBase: realBase }, { force });

describe('sandbox seed', () => {
  it('copies exactly the settings files: settings, input config, cli-types, binding profiles', () => {
    const result = seed();
    expect(result.seeded).toBe(true);
    expect(listFiles(sandboxBase)).toEqual([
      'Helm/config/input-config.yaml',
      'Helm/config/settings.yaml',
      'Helm/profiles/1/config/cli-types.yaml',
      'Helm/profiles/1/config/profiles/default.yaml',
    ]);
  });

  it('never copies projects, plans, sequences, contexts, memories, sessions, tasks, artifacts, logs or any secret', () => {
    seed();
    const copied = listFiles(sandboxBase).join('\n') + '\n' + listFiles(sandboxDir).join('\n');
    for (const forbidden of [
      'projects.json', 'plans/', 'plan-sequences', 'plan-contexts', 'memories', 'sessions.yaml', 'scheduled-tasks',
      'mqtt-triggers', 'artifacts', 'artifact-attachments', 'helm.log', 'mobile-secrets', 'mobile-devices', 'peer-secrets',
      'mobile-chat-journal', 'user-profiles', 'helm-hook.exe', '.backup-', '.bak-',
    ]) {
      expect(copied, forbidden).not.toContain(forbidden);
    }
  });

  it('strips machine identity, secrets and instance-specific state from the copied settings', () => {
    seed();
    const text = readFileSync(join(sandboxBase, 'Helm', 'config', 'settings.yaml'), 'utf8');
    const copied = YAML.parse(text) as Record<string, unknown>;
    for (const key of SEED_DROPPED_SETTINGS_KEYS) expect(copied, key).not.toHaveProperty(key);
    expect(text).not.toContain('REAL-SHARED-BEARER-TOKEN');
    // ...but keeps the settings the user asked for (themes, tool/injection settings).
    expect(copied).toMatchObject({
      activeProfile: 'default',
      notifications: true,
      editorPrefs: { theme: 'solarized' },
      hookInjections: { sessionInstructions: 'custom' },
    });
  });

  it('is copy-only: the real install is byte- and mtime-identical afterwards', () => {
    // Age every source file so an accidental touch would show in mtimeMs.
    const old = new Date('2020-01-01T00:00:00Z');
    const age = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) age(full); else utimesSync(full, old, old);
      }
    };
    age(realBase);
    const before = snapshot(realBase);
    seed();
    seed(true);
    expect(snapshot(realBase)).toEqual(before);
  });

  it('runs once: a later seed does not overwrite the sandbox\'s own edits', () => {
    seed();
    const settingsFile = join(sandboxBase, 'Helm', 'config', 'settings.yaml');
    writeFileSync(settingsFile, 'edited-in-sandbox: true\n');
    const again = seed();
    expect(again).toMatchObject({ seeded: false, reason: 'already seeded' });
    expect(readFileSync(settingsFile, 'utf8')).toBe('edited-in-sandbox: true\n');
    expect(existsSync(join(sandboxDir, SANDBOX_SEED_MARKER))).toBe(true);
  });

  it('--sandbox-reseed refreshes the copies on request', () => {
    seed();
    const settingsFile = join(sandboxBase, 'Helm', 'config', 'settings.yaml');
    writeFileSync(settingsFile, 'edited-in-sandbox: true\n');
    expect(seed(true).seeded).toBe(true);
    expect(readFileSync(settingsFile, 'utf8')).toContain('activeProfile');
  });

  it('skips a settings file that does not parse instead of copying raw text past the key filter', () => {
    write(join(realBase, 'Helm', 'config', 'settings.yaml'), 'mcp: {authToken: SECRET\n  : [broken');
    seed();
    expect(existsSync(join(sandboxBase, 'Helm', 'config', 'settings.yaml'))).toBe(false);
  });

  it('refuses to seed when the sandbox app-data overlaps the real one', () => {
    expect(() => seedSandboxSettings({ dir: realBase, appDataBase: join(realBase, 'x'), realAppDataBase: realBase })).toThrow(/overlaps/);
  });

  it('a missing real install seeds nothing and does not throw', () => {
    rmSync(realBase, { recursive: true, force: true });
    expect(seed()).toMatchObject({ seeded: true, copied: [] });
  });
});
