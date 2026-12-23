/**
 * The CLI types shipped in src/config/cli-types.yaml are what a brand-new
 * install gets. Before this file existed, a fresh install had zero CLI types
 * and could spawn nothing, so these tests guard the contents against drift:
 * the file must stay valid, canonical, and loadable by the real CliTypeStore
 * without being rewritten on first load.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import * as yaml from 'yaml';

import { CliTypeStore } from '../src/config/cli-type-store.js';
import type { CliTypeConfig } from '../src/config/loader.js';
const SHIPPED_PATH = path.join(process.cwd(), 'src', 'config', 'cli-types.yaml');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EXPECTED_NAMES = ['Claude Code', 'Codex', 'GitHub Copilot CLI', 'cmd'];

const shippedRaw = fs.readFileSync(SHIPPED_PATH, 'utf8');
const shipped = yaml.parse(shippedRaw) as Record<string, CliTypeConfig>;
const entries = Object.entries(shipped);

describe('shipped cli-types.yaml', () => {
  it('keys every entry by its own UUID identity', () => {
    for (const [key, config] of entries) {
      expect(key).toMatch(UUID_RE);
      expect(config.id).toBe(key);
    }
  });

  it('ships the same shell deletion guardrail for Claude, Codex, and Copilot', () => {
    const agentConfigs = entries
      .map(([, config]) => config)
      .filter((config) => config.provider === 'claude' || config.provider === 'codex' || config.provider === 'copilot');
    const rules = agentConfigs.map((config) => config.hooks?.denyRules?.find(
      (rule): rule is { commandPattern: string; reason: string } =>
        typeof rule === 'object' && rule !== null &&
        'commandPattern' in rule && typeof rule.commandPattern === 'string',
    ));

    expect(rules).toHaveLength(3);
    expect(rules.every(Boolean)).toBe(true);
    expect(new Set(rules.map((rule) => rule?.commandPattern)).size).toBe(1);
    expect(new Set(rules.map((rule) => rule?.reason)).size).toBe(1);
    expect(rules[0]?.reason).toContain('coarse text match');
    expect(rules[0]?.reason).toContain('quoted mentions');
  });
});

describe('CliTypeStore against the shipped defaults', () => {
  const tempDir = path.join(os.tmpdir(), '.test-shipped-cli-types-' + Date.now());

  beforeEach(() => {
    fs.mkdirSync(tempDir, { recursive: true });
    fs.writeFileSync(path.join(tempDir, 'cli-types.yaml'), shippedRaw);
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('loads all four types without rewriting the file', () => {
    const before = fs.readFileSync(path.join(tempDir, 'cli-types.yaml'), 'utf8');
    const store = new CliTypeStore(tempDir);
    store.load();

    expect(store.list()).toHaveLength(EXPECTED_NAMES.length);
    // A rewrite on load would mean the shipped file is not in canonical schema.
    expect(fs.readFileSync(path.join(tempDir, 'cli-types.yaml'), 'utf8')).toBe(before);
  });
});
