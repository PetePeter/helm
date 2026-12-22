import { describe, it, expect, afterEach } from 'vitest';
import { ConfigLoader } from '../src/config/loader.js';
import * as fs from 'fs';
import * as path from 'path';
import * as YAML from 'yaml';
import { makeTempRoot } from './helpers/temp-root.js';

let root: string | undefined;

function writeYaml(relativePath: string, data: unknown): void {
  const fullPath = path.join(root!, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, YAML.stringify(data), 'utf8');
}

// CLI types are keyed by UUID; an entry without its `id` is re-keyed on load.
const API_ID = '11111111-1111-4111-8111-111111111111';
const CLI_ID = '22222222-2222-4222-8222-222222222222';
const CLI_TYPES = {
  [API_ID]: { id: API_ID, name: 'Model', displayName: 'Model', api: { baseUrl: 'http://127.0.0.1/v1', model: 'local', allowedTools: [], autoMemory: false, future: 7, systemPrompt: 'clear me' } },
  [CLI_ID]: { id: CLI_ID, name: 'Shell', displayName: 'Shell', provider: null, spawnCommand: 'cmd.exe', headlessCommand: 'old', future: 9 },
};

function makeLoader(settings: Record<string, unknown> = {}): ConfigLoader {
  root ??= makeTempRoot('helm-auto-memory-');
  writeYaml('cli-types.yaml', CLI_TYPES);
  writeYaml('bindings.yaml', {});
  writeYaml('settings.yaml', { hapticFeedback: true, notifications: true, escProtectionEnabled: true, ...settings });
  writeYaml('input-config.yaml', {});
  const loader = new ConfigLoader(root);
  loader.load();
  return loader;
}

function reload(): ConfigLoader {
  const loader = new ConfigLoader(root!);
  loader.load();
  return loader;
}

describe('autoMemory settings', () => {
  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it('defaults malformed switches to enabled', () => {
    expect(makeLoader({ autoMemory: { autoRecall: null, ideaPrompt: 5 } }).getAutoMemoryConfig())
      .toEqual({ autoRecall: true, ideaPrompt: true });
  });

  it('changes one switch at a time and retires only named keys', () => {
    const loader = makeLoader({ autoMemory: { recordingModel: API_ID, autoSave: true, judgePrompt: 'old', ideaPrompt: true, future: 8 } });
    loader.setAutoMemoryConfig({ autoRecall: false });
    expect(reload().getAutoMemoryConfig()).toEqual({ autoRecall: false, ideaPrompt: true });
    loader.setAutoMemoryConfig({ ideaPrompt: false });
    expect(reload().getAutoMemoryConfig()).toEqual({ autoRecall: false, ideaPrompt: false });
    expect(YAML.parse(fs.readFileSync(path.join(root!, 'settings.yaml'), 'utf8')).autoMemory)
      .toEqual({ autoRecall: false, ideaPrompt: false, future: 8 });
  });

  it('drops legacy tool fields on save and retains extensions', () => {
    const loader = makeLoader();
    const file = path.join(root!, 'cli-types.yaml');
    expect(fs.readFileSync(file, 'utf8')).toBe(YAML.stringify(CLI_TYPES));
    loader.updateCliType(API_ID, 'Model', [], 0, {
      api: { baseUrl: 'http://127.0.0.1/v1', model: 'updated', allowedTools: [] },
    });
    const tools = YAML.parse(fs.readFileSync(file, 'utf8'));
    expect(tools[CLI_ID].future).toBe(9);
    expect(tools[CLI_ID]).not.toHaveProperty('headlessCommand');
    expect(tools[API_ID].api).toMatchObject({ model: 'updated', future: 7 });
    expect(tools[API_ID].api).not.toHaveProperty('autoMemory');
    expect(tools[API_ID].api).not.toHaveProperty('systemPrompt');
  });
});
