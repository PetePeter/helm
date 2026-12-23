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

function makeLoader(settings: Record<string, unknown> = {}, cliTypes: Record<string, unknown> = CLI_TYPES): ConfigLoader {
  root ??= makeTempRoot('helm-auto-memory-');
  writeYaml('cli-types.yaml', cliTypes);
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

describe('retired memory settings', () => {
  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it('drops the named settings section on save and preserves other unknown settings', () => {
    const loader = makeLoader({ autoMemory: { autoRecall: false, ideaPrompt: true }, futureSetting: { keep: 9 } });
    loader.setReminderDelivery({ helmMsgRules: 'off' });

    const saved = YAML.parse(fs.readFileSync(path.join(root!, 'settings.yaml'), 'utf8'));
    expect(saved).not.toHaveProperty('autoMemory');
    expect(saved.futureSetting).toEqual({ keep: 9 });
    expect(saved.reminderDelivery).toMatchObject({ helmMsgRules: 'off' });
  });

  it('drops the dreaming section on load, keeps unknown settings, and never brings it back', () => {
    makeLoader({ dreaming: { prompt: 'My own dream prompt' }, futureSetting: { keep: 9 } });
    const settings = () => YAML.parse(fs.readFileSync(path.join(root!, 'settings.yaml'), 'utf8'));
    expect(settings()).not.toHaveProperty('dreaming');

    reload().setReminderDelivery({ helmMsgRules: 'off' });
    expect(settings()).not.toHaveProperty('dreaming');
    expect(settings().futureSetting).toEqual({ keep: 9 });
  });

  it('drops only ideasPrompt from CLI disabled injections on load and save', () => {
    const cliTypes = {
      [CLI_ID]: {
        id: CLI_ID, name: 'Shell', displayName: 'Shell', provider: null, spawnCommand: 'cmd.exe',
        disabledHookInjections: ['todosPrompt', 'ideasPrompt'],
      },
    };
    const loader = makeLoader({}, cliTypes);

    expect(loader.getCliTypeEntry(CLI_ID)?.disabledHookInjections).toEqual(['todosPrompt']);
    expect(YAML.parse(fs.readFileSync(path.join(root!, 'cli-types.yaml'), 'utf8'))[CLI_ID].disabledHookInjections)
      .toEqual(['todosPrompt']);

    loader.updateCliType(CLI_ID, 'Shell', [], 0, { disabledHookInjections: ['etaPrompt', 'ideasPrompt', 'futureInjection'] });
    expect(loader.getCliTypeEntry(CLI_ID)?.disabledHookInjections).toEqual(['etaPrompt', 'futureInjection']);
    expect(YAML.parse(fs.readFileSync(path.join(root!, 'cli-types.yaml'), 'utf8'))[CLI_ID].disabledHookInjections)
      .toEqual(['etaPrompt', 'futureInjection']);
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

  it('drops the retired saveMemoriesOnClose option on save and retains extensions', () => {
    const loader = makeLoader({}, { [CLI_ID]: { ...CLI_TYPES[CLI_ID], saveMemoriesOnClose: false } });
    expect(loader.getCliTypeEntry(CLI_ID)).not.toHaveProperty('saveMemoriesOnClose');

    loader.updateCliType(CLI_ID, 'Shell', [], 0, { largeTextAsTempFile: true });

    const saved = YAML.parse(fs.readFileSync(path.join(root!, 'cli-types.yaml'), 'utf8'))[CLI_ID];
    expect(saved).not.toHaveProperty('saveMemoriesOnClose');
    expect(saved).toMatchObject({ future: 9, largeTextAsTempFile: true });
  });

  it('loads retired Mess tool names in a saved API allow-list unchanged', () => {
    makeLoader();
    const retiredNames = ['mess_check', 'mess_post'];
    const file = path.join(root!, 'cli-types.yaml');
    const cliTypes = YAML.parse(fs.readFileSync(file, 'utf8'));
    cliTypes[API_ID].api.allowedTools = retiredNames;
    writeYaml('cli-types.yaml', cliTypes);

    const loaded = reload();

    expect(loaded.getCliTypeEntry(API_ID)?.api?.allowedTools).toEqual(retiredNames);
  });
});
