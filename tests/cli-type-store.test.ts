import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { CliTypeStore } from '../src/config/cli-type-store.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const TEST_DIR = path.join(os.tmpdir(), '.test-cli-type-store-' + Date.now());

beforeEach(() => fs.mkdirSync(TEST_DIR, { recursive: true }));
afterEach(() => fs.rmSync(TEST_DIR, { recursive: true, force: true }));

describe('CliTypeStore', () => {
  it('save and reload preserves all fields', () => {
    const store = new CliTypeStore(TEST_DIR);
    store.load();
    store.add('cc', { name: 'Claude', initialPrompt: [{ label: 'hi', sequence: 'hello' }], spawnCommand: 'claude' });
    const fresh = new CliTypeStore(TEST_DIR);
    fresh.load();
    expect(fresh.get('cc')?.spawnCommand).toBe('claude');
    expect(fresh.get('cc')?.initialPrompt).toHaveLength(1);
  });

  it('load() with corrupt YAML does not throw and returns empty store', () => {
    const store = new CliTypeStore(TEST_DIR);
    fs.writeFileSync(store.filePath, ':\n  bad: [unterminated', 'utf8');
    expect(() => store.load()).not.toThrow();
    expect(store.list()).toEqual([]);
  });

  /**
   * `pasteMode` was removed along with the four non-pty delivery modes. A user
   * config written before that removal still carries the key, sometimes with a
   * value that no longer means anything. Loading must treat it as inert data,
   * never as a parse error — there is no schema validation here by design, and
   * this pins that guarantee rather than leaving it to be true by accident.
   */
  it('loads a config carrying a removed pasteMode key without throwing', () => {
    fs.writeFileSync(
      path.join(TEST_DIR, 'cli-types.yaml'),
      'cc:\n  name: Claude\n  pasteMode: sendkeys\n  initialPrompt: []\n',
      'utf8',
    );

    const store = new CliTypeStore(TEST_DIR);
    expect(() => store.load()).not.toThrow();
    expect(store.get('cc')?.name).toBe('Claude');
  });

  describe('provider auto-migration + setCliTypeProvider', () => {
    function seed(yaml: string): void {
      fs.writeFileSync(path.join(TEST_DIR, 'cli-types.yaml'), yaml, 'utf8');
    }

    it('migrates an inferred provider on load and persists it once', () => {
      seed('cc:\n  name: Claude Code\n  spawnCommand: claude --session-id {x}\n  initialPrompt: []\n');

      const store = new CliTypeStore(TEST_DIR);
      store.load();
      expect(store.get('cc')?.provider).toBe('claude');
      // Persisted, not just in-memory — a fresh store reads it back.
      const fresh = new CliTypeStore(TEST_DIR);
      fresh.load();
      expect(fresh.get('cc')?.provider).toBe('claude');
    });

    it('takes the hooks block as authoritative when inferring', () => {
      seed('cx:\n  name: Codex\n  hooks:\n    provider: codex\n    configPath: ~/.codex/hooks.json\n    events: [Stop]\n');

      const store = new CliTypeStore(TEST_DIR);
      store.load();
      expect(store.get('cx')?.provider).toBe('codex');
    });

    it('never overwrites an explicit provider, even when the name disagrees', () => {
      seed('cp:\n  name: Copilot\n  provider: claude\n  initialPrompt: []\n');

      const store = new CliTypeStore(TEST_DIR);
      store.load();
      expect(store.get('cp')?.provider).toBe('claude');
    });

    it('leaves an API tool with no signal unmapped: only CLI tools need a provider', () => {
      seed('api:\n  name: local\n  initialPrompt: []\n  api:\n    baseUrl: http://127.0.0.1:8080/v1\n    model: m\n');

      const store = new CliTypeStore(TEST_DIR);
      store.load();
      expect(store.get('api')?.provider).toBeUndefined();
    });
  });
});
